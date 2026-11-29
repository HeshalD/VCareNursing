# Registers (or re-registers) a Windows Scheduled Task that runs
# sync-local-db-from-prod.sh every night at 00:00.
# If the PC is off/asleep at midnight, the task runs as soon as you're next logged on.
#   Register:   powershell -ExecutionPolicy Bypass -File scripts\register-db-sync-task.ps1
#   Run now:    Start-ScheduledTask -TaskName "VCare Local DB Sync"
#   Remove:     Unregister-ScheduledTask -TaskName "VCare Local DB Sync" -Confirm:$false

$TaskName = 'VCare Local DB Sync'
$Bash     = 'C:\Program Files\Git\bin\bash.exe'
$Script   = (Join-Path $PSScriptRoot 'sync-local-db-from-prod.sh') -replace '\\', '/'

$action   = New-ScheduledTaskAction -Execute $Bash -Argument "-l `"$Script`""
$trigger  = New-ScheduledTaskTrigger -Daily -At '00:00'
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
              -ExecutionTimeLimit (New-TimeSpan -Hours 1) -MultipleInstances IgnoreNew
$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited

Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings `
  -Principal $principal -Description 'Nightly copy of the production VCare DB into the local Postgres (read-only on prod).' -Force | Out-Null

Get-ScheduledTask -TaskName $TaskName | Get-ScheduledTaskInfo | Select-Object TaskName, NextRunTime
