# Windows PowerShell 5.1, MTA. Keep this source ASCII for legacy code pages.
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
function Fail([string]$why) { $script:reason = $why; throw $why }
function Emit($obj) { [Console]::WriteLine(($obj | ConvertTo-Json -Depth 8 -Compress)) }
function Digest([string]$text) {
  $hash = [Security.Cryptography.SHA256]::Create()
  try { return [BitConverter]::ToString($hash.ComputeHash([Text.Encoding]::UTF8.GetBytes($text))).Replace('-', '').ToLowerInvariant() }
  finally { $hash.Dispose() }
}
function Nodes($parent, $spec) {
  if (!$spec -or !$spec.type) { Fail 'selector_required' }
  $kind = [Windows.Automation.ControlType].GetField($spec.type).GetValue($null)
  $condition = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ControlTypeProperty, $kind)
  foreach ($node in $parent.FindAll([Windows.Automation.TreeScope]::Descendants, $condition)) {
    $cur = $node.Current
    if ($spec.id -and $cur.AutomationId -cne $spec.id) { continue }
    if ($spec.idHash -and (Digest $cur.AutomationId) -ne $spec.idHash) { continue }
    if ($spec.name -and $cur.Name -cne $spec.name) { continue }
    if ($spec.nameHash -and (Digest $cur.Name) -ne $spec.nameHash) { continue }
    if ($spec.class -and $cur.ClassName -cne $spec.class) { continue }
    if ($spec.parentId -and [Windows.Automation.TreeWalker]::ControlViewWalker.GetParent($node).Current.AutomationId -cne $spec.parentId) { continue }
    $node
  }
}
function Find($role, $match = $null) {
  $spec = $config.controls.$role
  $parent = $window
  if ($spec.container) { $parent = Find $spec.container }
  $found = @(Nodes $parent $spec | Where-Object { !$match -or (& $match $_) })
  if ($found.Count -ne 1) { Fail 'control_missing_or_ambiguous' }
  return $found[0]
}
function Pattern($node, $kind) {
  $value = $null
  if (!$node.TryGetCurrentPattern($kind, [ref]$value)) { Fail 'control_pattern_missing' }
  return $value
}
function Click($node) {
  if (!$node.Current.IsEnabled -or $node.Current.IsOffscreen) { Fail 'control_unavailable' }
  $value = $null
  if ($node.TryGetCurrentPattern([Windows.Automation.SelectionItemPattern]::Pattern, [ref]$value)) { $value.Select() }
  else { (Pattern $node ([Windows.Automation.InvokePattern]::Pattern)).Invoke() }
}
function Field($node, $role) {
  switch ($config.controls.$role.field) {
    'Value' { return (Pattern $node ([Windows.Automation.ValuePattern]::Pattern)).Current.Value }
    'HelpText' { return $node.Current.HelpText }
    'AutomationId' { return $node.Current.AutomationId }
    default { return $node.Current.Name }
  }
}
function Account {
  $text = Field (Find 'account') 'account'
  $addresses = [regex]::Matches($text, '[\w.+-]+@[\w.-]+\.[\w-]+')
  if ($addresses.Count -ne 1) { Fail 'account_unverified' }
  return 'win-' + (Digest $addresses[0].Value.ToLowerInvariant()).Substring(0, 24)
}
function Conversation($node) {
  # A verified, persistent conversation key must be present in both the
  # active view and the history row. UIA RuntimeId is NEVER a thread ID.
  $text = Field $node 'historyItem'
  $match = [regex]::Match($text, $config.conversationPattern)
  if (!$match.Success -or $match.Groups['id'].Value -cnotmatch '^[A-Za-z0-9_-]{6,160}$') { Fail 'conversation_unverified' }
  return $match.Groups['id'].Value
}
function Active {
  $active = Find 'activeThread'
  $text = Field $active 'activeThread'
  $match = [regex]::Match($text, $config.conversationPattern)
  if (!$match.Success -or $match.Groups['id'].Value -cnotmatch '^[A-Za-z0-9_-]{6,160}$') { Fail 'conversation_unverified' }
  return $match.Groups['id'].Value
}
function Selected($role) {
  $node = Find $role
  $value = $null
  if ($node.TryGetCurrentPattern([Windows.Automation.SelectionItemPattern]::Pattern, [ref]$value)) { return $value.Current.IsSelected }
  if ($node.TryGetCurrentPattern([Windows.Automation.TogglePattern]::Pattern, [ref]$value)) { return $value.Current.ToggleState -eq 'On' }
  Fail 'selection_unverified'
}
function Folder($node, $role) {
  $value = Field $node $role
  if ($value -notmatch '^(?:[A-Za-z]:[\\/]|\\\\[^\\]+\\[^\\]+)') { return $false }
  return [IO.Path]::GetFullPath($value).TrimEnd('\') -eq [IO.Path]::GetFullPath($request.dir).TrimEnd('\')
}
function Model {
  $value = Field (Find 'model') 'model'
  $names = [regex]::Matches($value, '(?i)\b(Neon|Helium)\b')
  if ($names.Count -ne 1) { Fail 'model_unverified' }
  if ($names[0].Value -ieq 'Neon') { return 'Neon' }
  return 'Helium'
}
function VerifyWindow {
  if ($window.Current.ProcessId -ne $app.Id -or $window.Current.NativeWindowHandle -ne $handle -or
      $app.HasExited -or !$window.Current.IsEnabled -or (Account) -cne $alias) { Fail 'target_changed' }
}
function VerifyThread {
  VerifyWindow
  if ((Active) -cne $thread) { Fail 'conversation_changed' }
}
function VerifyWorkspace {
  VerifyThread
  if (!(Selected 'task') -or !(Folder (Find 'selectedFolder') 'selectedFolder')) { Fail 'target_changed' }
}
function VerifyTarget {
  VerifyWorkspace
  if ($request.model -and (Model) -cne $request.model) { Fail 'model_unverified' }
}
function CreationReceipt {
  # Must be a dedicated, client-issued creation acknowledgement. A vacuous
  # history lookup, a blank editor, and a new UIA RuntimeId prove nothing.
  $value = Field (Find 'creationReceipt') 'creationReceipt'
  $proof = [regex]::Match($value, $config.creationPattern)
  $created = 0L
  if (!$proof.Success -or $proof.Value -cne $value -or
      $proof.Groups['id'].Value -cnotmatch '^[A-Za-z0-9_-]{6,160}$' -or
      ![long]::TryParse($proof.Groups['createdMs'].Value, [ref]$created) -or
      $created -lt $clickedAt -or $created -gt [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()) {
    Fail 'creation_unverified'
  }
  return @{ id=$proof.Groups['id'].Value; createdMs=$created }
}
function OpenThread {
  $list = Find 'history'
  $rows = @(Nodes $list $config.controls.historyItem | Where-Object { (Conversation $_) -ceq $request.conv_id })
  if (!$rows.Count -and $config.historyIdTemplate) {
    $container = Pattern $list ([Windows.Automation.ItemContainerPattern]::Pattern)
    $key = $config.historyIdTemplate.Replace('{id}', $request.conv_id)
    $property = [Windows.Automation.AutomationElement]::AutomationIdProperty
    $item = $container.FindItemByProperty($null, $property, $key)
    if (!$item -or $container.FindItemByProperty($item, $property, $key)) { Fail 'history_not_visible' }
    $virtual = $null
    if ($item.TryGetCurrentPattern([Windows.Automation.VirtualizedItemPattern]::Pattern, [ref]$virtual)) { $virtual.Realize() }
    $rows = @($item)
  }
  if ($rows.Count -ne 1 -or (Conversation $rows[0]) -cne $request.conv_id) { Fail 'history_not_visible' }
  if ($rows[0].Current.IsOffscreen) { (Pattern $rows[0] ([Windows.Automation.ScrollItemPattern]::Pattern)).ScrollIntoView() }
  VerifyWindow
  Click $rows[0]
  Start-Sleep -Milliseconds 350
  if ((Active) -cne $request.conv_id) { Fail 'conversation_changed' }
}
function Probe($node, $parentIndex, $depth) {
  if ($depth -gt 32 -or $script:index -ge 2000) { return }
  $current = $node.Current
  $here = $script:index++
  # Do not export UI names, chat text, window titles, email, paths, or raw IDs.
  [ordered]@{ index=$here; parent=$parentIndex; type=$current.ControlType.ProgrammaticName.Split('.')[-1];
    idHash=$(if ($current.AutomationId) { Digest $current.AutomationId });
    hasName=[bool]$current.Name; offscreen=$current.IsOffscreen;
    patterns=@($node.GetSupportedPatterns() | ForEach-Object { $_.ProgrammaticName }) }
  $walker = [Windows.Automation.TreeWalker]::ControlViewWalker
  $child = $walker.GetFirstChild($node)
  while ($child -and $script:index -lt 2000) { Probe $child $here ($depth + 1); $child = $walker.GetNextSibling($child) }
}
$script:reason = 'uia_unavailable'
try {
  Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
  $request = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd())) | ConvertFrom-Json
  if ($request.action -eq 'probe') { $exe = $request.exe }
  else { $config = Get-Content -Raw -LiteralPath $request.profile -Encoding UTF8 | ConvertFrom-Json; $exe = $config.exe }
  if ($exe -notmatch '^[A-Za-z]:\\.+\.exe$') { Fail 'client_path_required' }
  $session = [Diagnostics.Process]::GetCurrentProcess().SessionId
  $apps = @([Diagnostics.Process]::GetProcessesByName([IO.Path]::GetFileNameWithoutExtension($exe)) | Where-Object {
    $_.SessionId -eq $session -and $_.Path -eq $exe -and $_.MainWindowHandle -ne 0 })
  if ($apps.Count -ne 1) { Fail 'client_window_required' }
  $app = $apps[0]
  $handle = $app.MainWindowHandle.ToInt64()
  $condition = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ProcessIdProperty, $app.Id)
  $windows = @([Windows.Automation.AutomationElement]::RootElement.FindAll([Windows.Automation.TreeScope]::Children, $condition) | Where-Object { !$_.Current.IsOffscreen })
  if ($windows.Count -ne 1 -or $windows[0].Current.NativeWindowHandle -ne $handle) { Fail 'client_window_ambiguous' }
  $window = $windows[0]
  $identity = "$($app.Id):$($app.StartTime.Ticks):$handle"
  if ($request.action -eq 'probe') {
    $script:index = 0
    Emit @{ok=$true; nodes=@(Probe $window -1 0); truncated=($script:index -ge 2000)}
    exit 0
  }
  $alias = Account
  if ($request.account -and $request.account -cne $alias) { Fail 'account_changed' }
  if ($request.window -and $identity -cne $request.window) { Fail 'target_changed' }
  if ($request.action -eq 'account') { Emit @{ok=$true; account=$alias}; exit 0 }
  if ($request.action -eq 'read-model') { Emit @{ok=$true; model=(Model)}; exit 0 }
  if ($request.action -eq 'check') { VerifyWindow; Emit @{ok=$true; model=(Model); account=$alias}; exit 0 }
  if ($config.persistentIdsVerified -isnot [bool] -or !$config.persistentIdsVerified -or !$config.conversationPattern) { Fail 'persistent_id_required' }
  if ($request.action -eq 'attention') {
    # Only inspect the requested active thread. Never navigate or approve anything.
    VerifyWindow
    if ((Active) -cne $request.conv_id -or !$config.controls.attention) { Fail 'attention_unverified' }
    $notices = @(Nodes $window $config.controls.attention | Where-Object { !$_.Current.IsOffscreen })
    if ($notices.Count -gt 1) { Fail 'attention_unverified' }
    Emit @{ok=$true; attention=($notices.Count -eq 1)}
    exit 0
  }
  $creation = $null
  if ($request.action -eq 'prepare') {
    if ($config.creationReceiptVerified -isnot [bool] -or !$config.creationReceiptVerified -or
        !$config.controls.creationReceipt -or !$config.creationPattern) { Fail 'creation_unverified' }
    $previous = $null
    $known = @(Nodes (Find 'history') $config.controls.historyItem | ForEach-Object { Conversation $_ })
    if (@(Nodes $window $config.controls.activeThread).Count) { $previous = Active }
    $newChat = Find 'newChat'
    VerifyWindow
    $clickedAt = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    Click $newChat
    Start-Sleep -Milliseconds 350
    # Bind before touching Task/Folder. A switch to an unseen virtualized
    # history row cannot supply the fresh creation receipt for that old row.
    $creation = CreationReceipt
    $thread = $creation.id
    if ($previous -ceq $thread -or $known -ccontains $thread -or $request.excluded -ccontains $thread) { Fail 'not_a_fresh_thread' }
    VerifyThread
    if (!(Selected 'task')) {
      $taskButton = Find 'task'
      VerifyThread
      Click $taskButton
      Start-Sleep -Milliseconds 350
    }
    VerifyThread
    if (!(Selected 'task')) { Fail 'selection_unverified' }
    # Only select an existing grant. Never click Add, Allow, UAC, or a system dialog.
    $folderButton = Find 'folder'
    VerifyThread
    Click $folderButton
    Start-Sleep -Milliseconds 350
    VerifyThread
    $folderItem = Find 'folderItem' { param($item) Folder $item 'folderItem' }
    VerifyThread
    Click $folderItem
    Start-Sleep -Milliseconds 350
    VerifyTarget
    if ((Pattern (Find 'editor') ([Windows.Automation.ValuePattern]::Pattern)).Current.Value) { Fail 'draft_present' }
    VerifyTarget
  } elseif ($request.action -eq 'select') {
    $thread = $request.conv_id
    # A freshly created review is already on its pinned thread: do not
    # navigate back if the user switched away between helper invocations.
    if (!$request.window) { OpenThread }
    VerifyWorkspace
    if ((Model) -cne $request.model) {
      $selector = Find 'model'
      VerifyWorkspace
      Click $selector
      Start-Sleep -Milliseconds 350
      VerifyThread
      $choice = Find $request.model
      VerifyWorkspace
      Click $choice
      Start-Sleep -Milliseconds 350
    }
    VerifyTarget
  } elseif ($request.action -eq 'send') {
    $thread = $request.conv_id
    VerifyTarget
    $editor = Pattern (Find 'editor') ([Windows.Automation.ValuePattern]::Pattern)
    if ($editor.Current.Value) { Fail 'draft_present' }
    VerifyTarget
    $editor.SetValue($request.prompt)
    $button = Find 'send'
    $action = Pattern $button ([Windows.Automation.InvokePattern]::Pattern)
    if (!$button.Current.IsEnabled -or $button.Current.IsOffscreen -or
        (Pattern (Find 'editor') ([Windows.Automation.ValuePattern]::Pattern)).Current.Value -cne $request.prompt) { Fail 'draft_changed' }
    VerifyTarget
    if (-not [Windows.Automation.Automation]::Compare($button, (Find 'send'))) { Fail 'target_changed' }
    VerifyTarget
    $action.Invoke()
  } else { Fail 'unknown_action' }
  Emit @{ok=$true; account=$alias; window=$identity; conv_id=$thread; model=(Model); creation=$creation}
} catch { Emit @{ok=$false; error=$script:reason}; exit 1 }
