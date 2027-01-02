# Read-only, non-interactive UIA capability check. ASCII source for Windows PowerShell 5.1.
# No clipboard, screenshots, process command lines, GetCurrentPattern actions or file writes.
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$report = @{ok=$false; partial=$false; client=$false; uniqueWindow=$false; uia=$false; profile=$false}
function HasPattern($node, $pattern) {
  if (!$node) { return $false }
  $patternObject = $null
  return $node.TryGetCurrentPattern($pattern, [ref]$patternObject)
}
function Selector($role) {
  # Read only identifiers and control types. Never obtain arbitrary UIA Names or Values.
  $spec = $config.controls.$role
  if (!$spec -or !$spec.type -or (!$spec.id -and !$spec.parentId)) { return $null }
  $control = [Windows.Automation.ControlType].GetField($spec.type)
  if (!$control) { return $null }
  $filter = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ControlTypeProperty, $control.GetValue($null))
  $found = @($window.FindAll([Windows.Automation.TreeScope]::Descendants, $filter) | Where-Object {
    (!$spec.id -or $_.Current.AutomationId -ceq $spec.id) -and
    (!$spec.parentId -or [Windows.Automation.TreeWalker]::ControlViewWalker.GetParent($_).Current.AutomationId -ceq $spec.parentId) -and
    !$_.Current.IsOffscreen
  })
  if ($found.Count -eq 1) { return $found[0] }
  return $null
}
function Label($labels) {
  # Match only constant UI chrome labels in the provider. Never enumerate text/chat rows.
  $found = @()
  foreach ($known in $labels) {
    $filter = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::NameProperty, $known)
    $found += @($window.FindAll([Windows.Automation.TreeScope]::Descendants, $filter) | Where-Object {
      !$_.Current.IsOffscreen -and $_.Current.ControlType.ProgrammaticName -in @('ControlType.Button', 'ControlType.TabItem', 'ControlType.RadioButton', 'ControlType.ComboBox', 'ControlType.MenuItem')
    })
  }
  if ($found.Count -eq 1) { return $found[0] }
  return $null
}
function Inspect {
  $request = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd())) | ConvertFrom-Json
  $config = $null
  if (Test-Path -LiteralPath $request.profile -PathType Leaf) {
    try { $config = Get-Content -Raw -LiteralPath $request.profile -Encoding UTF8 | ConvertFrom-Json }
    catch { $config = $null }
  }
  $report.profile = [bool]$config.controls
  $exe = $request.exe
  if (!$exe) { $exe = $config.exe }
  $name = 'Gemini'
  if ($exe) {
    if ($exe -notmatch '^[A-Za-z]:\\.+\.exe$') { return }
    $name = [IO.Path]::GetFileNameWithoutExtension($exe)
  }
  $session = [Diagnostics.Process]::GetCurrentProcess().SessionId
  $apps = @([Diagnostics.Process]::GetProcessesByName($name) | Where-Object {
    $_.SessionId -eq $session -and (!$exe -or $_.Path -eq $exe) -and $_.MainWindowHandle -ne 0 })
  $report.client = $apps.Count -gt 0
  if ($apps.Count -ne 1) { return }
  Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
  $report.uia = $true
  $condition = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ProcessIdProperty, $apps[0].Id)
  $windows = @([Windows.Automation.AutomationElement]::RootElement.FindAll([Windows.Automation.TreeScope]::Children, $condition) | Where-Object { !$_.Current.IsOffscreen })
  if ($windows.Count -ne 1 -or $windows[0].Current.NativeWindowHandle -ne $apps[0].MainWindowHandle.ToInt64()) { return }
  $window = $windows[0]
  $report.uniqueWindow = $true
  $task = Selector 'task'
  if (!$task) { $task = Label @('Task', 'Tasks', ([string][char]0x4efb + [char]0x52a1)) }
  $report.task = [bool]$task
  if ($task) {
    $pattern = $null
    if ($task.TryGetCurrentPattern([Windows.Automation.SelectionItemPattern]::Pattern, [ref]$pattern)) { $report.taskActive = $pattern.Current.IsSelected }
    elseif ($task.TryGetCurrentPattern([Windows.Automation.TogglePattern]::Pattern, [ref]$pattern)) { $report.taskActive = $pattern.Current.ToggleState -eq 'On' }
  }
  $folder = Selector 'folder'
  if (!$folder) { $folder = Label @('Folder', ([string][char]0x6587 + [char]0x4ef6 + [char]0x5939)) }
  $report.folder = [bool]$folder
  $report.selectedFolderControl = [bool](Selector 'selectedFolder')
  $model = Selector 'model'
  if (!$model) { $model = Label @('Neon','Helium') }
  $report.model = [bool]$model
  $report.modelAction = (HasPattern $model ([Windows.Automation.InvokePattern]::Pattern)) -or (HasPattern $model ([Windows.Automation.SelectionItemPattern]::Pattern))
  $report.editorPattern = HasPattern (Selector 'editor') ([Windows.Automation.ValuePattern]::Pattern)
  $report.sendPattern = HasPattern (Selector 'send') ([Windows.Automation.InvokePattern]::Pattern)
  $report.history = [bool](Selector 'history')
  $report.creationReceiptControl = [bool](Selector 'creationReceipt')
  $current = Selector 'activeThread'
  $report.threadControl = [bool]$current
  $report.threadKeyCandidate = [bool]($current -and $config.controls.activeThread.field -eq 'AutomationId' -and $current.Current.AutomationId)
}
try { Inspect; $report.ok = $true } catch { $report.partial = $true; $report.error = 'self_check_failed' }
[Console]::WriteLine(($report | ConvertTo-Json -Depth 3 -Compress))
