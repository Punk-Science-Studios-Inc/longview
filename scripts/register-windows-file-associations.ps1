param(
    [string]$ExecutablePath = (Join-Path $env:USERPROFILE '.local/bin/lv.exe'),
    [switch]$Check
)
$ErrorActionPreference = 'Stop'

if (-not $IsWindows -and $env:OS -ne 'Windows_NT') { throw 'File associations require Windows.' }
$ExecutablePath = [IO.Path]::GetFullPath($ExecutablePath)
if (-not (Test-Path -LiteralPath $ExecutablePath -PathType Leaf)) { throw "Executable missing: $ExecutablePath" }
$openCommand = '"' + $ExecutablePath + '" "%1"'
$classes = 'Registry::HKEY_CURRENT_USER\Software\Classes'
$programId = 'Longview.Markdown'

if (-not ('Longview.ShellAssociations' -as [type])) {
    Add-Type -Namespace Longview -Name ShellAssociations -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("shell32.dll")]
public static extern void SHChangeNotify(uint eventId, uint flags, System.IntPtr item1, System.IntPtr item2);
[System.Runtime.InteropServices.DllImport("shlwapi.dll", CharSet = System.Runtime.InteropServices.CharSet.Unicode)]
public static extern uint AssocQueryString(uint flags, uint kind, string association, string extra, System.Text.StringBuilder output, ref uint length);
'@
}

function Read-DefaultValue([string]$Key) {
    $item = Get-Item -LiteralPath $Key -ErrorAction SilentlyContinue
    if ($item) { return $item.GetValue('') }
}
function Set-RegistryValue([string]$Key, [string]$Name, [string]$Value) {
    New-Item -Path $Key -Force | Out-Null
    if ($Name -eq '') { Set-Item -LiteralPath $Key -Value $Value }
    else { New-ItemProperty -LiteralPath $Key -Name $Name -Value $Value -PropertyType String -Force | Out-Null }
}
function Read-AssociationString([string]$Extension, [uint32]$Kind) {
    $buffer = [Text.StringBuilder]::new(32768)
    [uint32]$length = $buffer.Capacity
    $result = [Longview.ShellAssociations]::AssocQueryString(0, $Kind, $Extension, 'open', $buffer, [ref]$length)
    if ($result -eq 0) { return $buffer.ToString() }
}

if ($Check) {
    $registered = Read-DefaultValue "$classes\$programId\shell\open\command"
    if ($registered -ne $openCommand) { throw 'Longview is not registered with the installed executable.' }
    $activeCommand = Read-AssociationString '.md' 1 # ASSOCSTR_COMMAND
    if ($activeCommand -ne $openCommand) { throw 'Choose Longview for .md files in Windows Settings > Apps > Default apps.' }
    Write-Output "Verified .md open command: $activeCommand"
    return
}

Set-RegistryValue "$classes\$programId" '' 'Markdown document'
Set-RegistryValue "$classes\$programId\DefaultIcon" '' ('"' + $ExecutablePath + '",0')
Set-RegistryValue "$classes\$programId\shell\open\command" '' $openCommand
Set-RegistryValue "$classes\Applications\lv.exe" 'FriendlyAppName' 'Longview'
Set-RegistryValue "$classes\Applications\lv.exe\shell\open\command" '' $openCommand

foreach ($extension in @('.md', '.markdown')) {
    Set-RegistryValue "$classes\Applications\lv.exe\SupportedTypes" $extension ''
    Set-RegistryValue "$classes\$extension\OpenWithProgids" $programId ''

    # Repair an existing Longview choice from a source-tree build. Preserve other apps
    # and Windows' protected UserChoice rather than replacing the user's default.
    $activeId = Read-AssociationString $extension 20 # ASSOCSTR_PROGID
    if ($activeId -and $activeId -ne $programId) {
        $activeCommand = Read-DefaultValue "Registry::HKEY_CLASSES_ROOT\$activeId\shell\open\command"
        if ($activeCommand -match '^"([^"\r\n]+)"\s+"%1"$') {
            $previousExecutable = $Matches[1]
            if ([IO.Path]::GetFileName($previousExecutable) -ieq 'longview.exe' -or $previousExecutable -ieq $ExecutablePath) {
                Set-RegistryValue "$classes\$activeId\shell\open\command" '' $openCommand
            }
        }
    }
}

$capabilities = 'Software\Longview\Capabilities'
Set-RegistryValue "Registry::HKEY_CURRENT_USER\$capabilities" 'ApplicationName' 'Longview'
Set-RegistryValue "Registry::HKEY_CURRENT_USER\$capabilities" 'ApplicationDescription' 'A quiet workspace for Markdown'
foreach ($extension in @('.md', '.markdown')) {
    Set-RegistryValue "Registry::HKEY_CURRENT_USER\$capabilities\FileAssociations" $extension $programId
}
Set-RegistryValue 'Registry::HKEY_CURRENT_USER\Software\RegisteredApplications' 'Longview' $capabilities

[Longview.ShellAssociations]::SHChangeNotify(0x08000000, 0, [IntPtr]::Zero, [IntPtr]::Zero)
Write-Output "Registered Longview for Markdown files: $ExecutablePath"
