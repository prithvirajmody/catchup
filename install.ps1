# Catch-up installer for Windows 10 and 11. Nothing needs an administrator: everything goes in your user folder.
#
# Open PowerShell (Start menu, type PowerShell, press Enter), paste this line and press Enter:
#
#   irm https://raw.githubusercontent.com/prithvirajmody/catchup/main/install.ps1 | iex
#
# Run it again any time to update Catch-up. Your profile, courses, notes and chats are never touched.
# Options (environment): CATCHUP_DIR (default %USERPROFILE%\Catch-up), CATCHUP_BRANCH (default main),
# CATCHUP_SRC (install from a local folder instead of downloading), CATCHUP_NO_LAUNCHER=1, CATCHUP_NO_OPEN=1.

function Install-Catchup {
  $ErrorActionPreference = 'Stop'
  $ProgressPreference = 'SilentlyContinue'   # the progress bar makes downloads in Windows PowerShell very slow
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

  $repo = 'prithvirajmody/catchup'
  $branch = if ($env:CATCHUP_BRANCH) { $env:CATCHUP_BRANCH } else { 'main' }
  $dir = if ($env:CATCHUP_DIR) { $env:CATCHUP_DIR } else { Join-Path $HOME 'Catch-up' }
  $py = Join-Path $dir '.venv\Scripts\python.exe'
  $env:PYTHONUTF8 = '1'
  $env:Path = "$HOME\.local\bin;$env:Path"
  $script:step = 0
  function Step($text) { $script:step++; Write-Host ''; Write-Host "$($script:step)/5  $text" -ForegroundColor Cyan }
  function Check($what) { if ($LASTEXITCODE -ne 0) { throw "$what failed (exit code $LASTEXITCODE)." } }
  # Other installers (uv, Claude Code) run in their own PowerShell: on a new PC the execution policy is Restricted,
  # and they exit when they see that, which would close the student's window if they ran in it.
  function Run-Installer($url, $what) {
    # Quiet unless it fails: their notes about PATH and next steps aren't for students.
    $out = powershell -NoProfile -ExecutionPolicy Bypass -Command "irm $url | iex" 2>&1 | Out-String
    if ($LASTEXITCODE -ne 0) { Write-Host $out; Check "Installing $what" }
    Write-Host "Installed $what"
  }

  Step "Downloading Catch-up into $dir"
  New-Item -ItemType Directory -Force -Path $dir | Out-Null
  if ($env:CATCHUP_SRC) {
    $src = $env:CATCHUP_SRC
  } else {
    # Your own files (profile.json, courses, calendar.json, chats) aren't in the download, so this never overwrites them.
    $tmp = Join-Path ([IO.Path]::GetTempPath()) ('catchup-' + [guid]::NewGuid())
    New-Item -ItemType Directory -Path $tmp | Out-Null
    Invoke-WebRequest -UseBasicParsing "https://codeload.github.com/$repo/zip/refs/heads/$branch" -OutFile "$tmp\catchup.zip"
    Expand-Archive -Path "$tmp\catchup.zip" -DestinationPath $tmp -Force
    $src = (Get-ChildItem -Path $tmp -Directory | Select-Object -First 1).FullName
  }
  # An older Catch-up from this folder may still be running: stop it, so the new version starts at the end.
  Get-CimInstance Win32_Process -Filter "Name LIKE 'python%'" -ErrorAction SilentlyContinue |
    Where-Object { $_.Name -like 'python*' -and $_.CommandLine -and $_.CommandLine.Contains("$dir\app\server.py") } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  robocopy $src $dir /E /XD .git .venv node_modules courses /NFL /NDL /NJH /NJS /NP | Out-Null
  if ($LASTEXITCODE -ge 8) { throw "Copying the files failed (robocopy exit code $LASTEXITCODE)." }
  $global:LASTEXITCODE = 0

  Step 'Setting up Python (this can take a minute)'
  if (-not (Get-Command uv -ErrorAction SilentlyContinue)) {
    Run-Installer 'https://astral.sh/uv/install.ps1' 'the Python manager (uv)'
    $env:Path = "$HOME\.local\bin;$env:Path"
  }
  uv venv -q -p 3.11 --allow-existing "$dir\.venv"; Check 'Creating the Python environment'
  uv pip install -q -p "$dir\.venv" -r "$dir\requirements.txt"; Check 'Installing the Python libraries'

  Step "Downloading the app's display libraries"
  & $py "$dir\tools\vendor.py"; Check 'Downloading the display libraries'

  Step 'Checking for the AI tutor (Claude Code)'
  $tutor = Get-Command claude, codex -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($tutor) {
    Write-Host "Found $($tutor.Source)"
  } else {
    Run-Installer 'https://claude.ai/install.ps1' 'Claude Code'
    $env:Path = "$HOME\.local\bin;$env:Path"
  }

  Step 'Opening Catch-up'
  if (-not $env:CATCHUP_NO_LAUNCHER) { & $py "$dir\tools\cli.py" launcher; Check 'Adding the shortcuts' }
  if ($env:CATCHUP_NO_OPEN) { & $py "$dir\app\launch.py" --no-open } else { & $py "$dir\app\launch.py" }
  Check 'Starting Catch-up'

  Write-Host ''
  Write-Host 'Done. ' -ForegroundColor Green -NoNewline
  Write-Host 'Catch-up is open in your browser and finishes setting up there.'
  Write-Host 'Next time, open Catch-up from your Start menu or Desktop. You can close this window.'
}

try {
  Install-Catchup
} catch {
  Write-Host ''
  Write-Host 'Catch-up could not be installed. ' -ForegroundColor Red -NoNewline
  Write-Host $_.Exception.Message
  Write-Host 'Check your internet connection and paste the same line again. If it keeps failing, send this message to whoever shared Catch-up with you.'
  if ($env:CATCHUP_STRICT) { throw }
}
