param([Parameter(Mandatory)][int]$BrowserPid)

$ErrorActionPreference = 'Stop'
Import-Module VirtualDesktop -RequiredVersion 1.5.11 -DisableNameChecking

# Never match by browser name: the user's other Edge windows must stay put.
$window = (Get-Process -Id $BrowserPid).MainWindowHandle
if ($window -eq [IntPtr]::Zero) { throw 'The MCP browser has no main window.' }
if ((Get-DesktopCount) -eq 1) { New-Desktop | Out-Null }
Move-Window -Desktop (Get-Desktop 1) -Hwnd $window | Out-Null
if ((Get-DesktopIndex -Desktop (Get-DesktopFromWindow -Hwnd $window)) -ne 1) {
    throw 'Could not move the MCP browser to the second virtual desktop.'
}
