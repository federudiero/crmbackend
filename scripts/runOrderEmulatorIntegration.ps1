$ErrorActionPreference = "Stop"

$repository = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$projectId = "crmsistem-d3009"
$jdk = "C:\Program Files\Java\jdk-21"

if (-not (Test-Path -LiteralPath (Join-Path $jdk "bin\java.exe"))) {
  throw "No se encontró el JDK aislado esperado en $jdk. No se modificó JAVA_HOME del sistema."
}

$env:JAVA_HOME = $jdk
$env:Path = "$(Join-Path $jdk 'bin');$env:Path"
$env:CRM_FIREBASE_EMULATOR_ONLY = "true"
$env:CRM_FIREBASE_PROJECT_ID = $projectId
$env:GCLOUD_PROJECT = $projectId
$env:GOOGLE_CLOUD_PROJECT = $projectId
$env:FIREBASE_CONFIG = '{"projectId":"crmsistem-d3009","storageBucket":"crmsistem-d3009.firebasestorage.app"}'
$env:FIREBASE_SERVICE_ACCOUNT = ""
$env:GOOGLE_APPLICATION_CREDENTIALS = ""

& (Join-Path $jdk "bin\java.exe") --version
if ($LASTEXITCODE -ne 0) { throw "El JDK local no puede ejecutarse." }

Set-Location -LiteralPath $repository
$debugLog = Join-Path $repository "firestore-debug.log"
$firebaseExit = 1
try {
  & npx.cmd -y firebase-tools@latest emulators:exec --project $projectId --config firebase.emulators.config --only auth,firestore "npm run test:integration:emulators"
  $firebaseExit = $LASTEXITCODE
} finally {
  if ((Test-Path -LiteralPath $debugLog) -and $debugLog.StartsWith($repository, [System.StringComparison]::OrdinalIgnoreCase)) {
    Remove-Item -LiteralPath $debugLog -Force
  }
}
exit $firebaseExit
