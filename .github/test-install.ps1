$ErrorActionPreference = 'Stop'
function Invoke-WebRequest {
    param([switch]$UseBasicParsing, [string]$Uri, [string]$OutFile, [int]$MaximumRedirection, [switch]$SkipHttpErrorCheck)
    $tag = $env:GITHUB_REF_NAME
    $base = $env:TEST_RELEASE_BASE
    $urlRemota = switch -Regex ($Uri) {
        '^https://api\.github\.com/repos/soaresfellipe/ninho/releases/latest$' {
            "$base/latest"
            break
        }
        '^https://github\.com/soaresfellipe/ninho/releases/download/([^/]+)/([^/]+)$' {
            if ($Matches[1] -cne $tag) { throw "Tag incorreta: $Uri" }
            $arquivo = $Matches[2]
            if ($env:TEST_UNTRUSTED -and $arquivo -eq 'ninho-x86_64-pc-windows-msvc.zip') { $arquivo = 'untrusted' }
            elseif ($env:TEST_TRUSTED_HOP -and $arquivo -eq 'ninho-x86_64-pc-windows-msvc.zip') { $arquivo = 'hop1' }
            "$base/$tag/$arquivo"
            break
        }
        default { throw "URL inesperada: $Uri" }
    }
    $resposta = Microsoft.PowerShell.Utility\Invoke-WebRequest -UseBasicParsing -MaximumRedirection 0 -SkipHttpErrorCheck $urlRemota
    if ($OutFile) {
        $conteudo = $resposta.Content
        if ($conteudo -is [string]) { $conteudo = [Text.Encoding]::UTF8.GetBytes($conteudo) }
        [IO.File]::WriteAllBytes($OutFile, $conteudo)
    }
    $resposta
}
function Get-KindPath {
    $chave = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment')
    try { return $chave.GetValueKind('Path') } catch { return $null } finally { $chave.Dispose() }
}
$kindAntes = Get-KindPath
$bin = Join-Path $env:LOCALAPPDATA 'ninho\bin'
if (Test-Path -LiteralPath $bin) { throw 'O diretório de instalação não está limpo.' }
Get-Content -LiteralPath './install.ps1' -Raw | Invoke-Expression
if ($bin -notin ([Environment]::GetEnvironmentVariable('Path', 'User') -split ';')) { throw 'PATH do usuário não foi atualizado.' }
if ((Get-Command ninho.exe).Source -ne (Join-Path $bin 'ninho.exe')) { throw 'ninho não ficou disponível no PATH da sessão.' }
& ./install.ps1 -Version $env:GITHUB_REF_NAME
Write-Output 'Instalação com tag e PATH do usuário conferidos.'

$kindDepois = Get-KindPath
$esperado = if ($null -eq $kindAntes) { [Microsoft.Win32.RegistryValueKind]::ExpandString } else { $kindAntes }
if ($kindDepois -cne $esperado) { throw "Tipo do valor Path mudou: $kindAntes -> $kindDepois" }
Write-Output "Tipo do valor Path do usuário preservado ($kindDepois)."

# Instalação via Cargo não pode ser sombreada pelo instalador.
$cargoHome = Join-Path $env:LOCALAPPDATA 'ninho-cargo-home'
New-Item -ItemType Directory -Path (Join-Path $cargoHome 'bin') -Force | Out-Null
Set-Content -LiteralPath (Join-Path $cargoHome 'bin\ninho.exe') -Value 'x'
$env:CARGO_HOME = $cargoHome
$falhou = $false
try { Get-Content -LiteralPath './install.ps1' -Raw | Invoke-Expression } catch {
    $falhou = $true
    if ($_.Exception.Message -notmatch 'cargo') { throw }
} finally { Remove-Item Env:CARGO_HOME }
if (-not $falhou) { throw 'Instalação via Cargo deveria ser recusada.' }
Write-Output 'Instalação via Cargo recusada para não sombrear o binário.'

# Salto confiável: 302 para github.com precisa ser seguido até o checksum OK.
$env:TEST_TRUSTED_HOP = '1'
try { Get-Content -LiteralPath './install.ps1' -Raw | Invoke-Expression } finally { Remove-Item Env:TEST_TRUSTED_HOP }
Write-Output 'Redirecionamento confiável seguido e checksum conferido.'

# Redirecionamento para host fora da lista precisa ser recusado sem tocar o binário.
$hashAntes = (Get-FileHash -LiteralPath (Join-Path $bin 'ninho.exe') -Algorithm SHA256).Hash
$env:TEST_UNTRUSTED = '1'
$falhou = $false
try { Get-Content -LiteralPath './install.ps1' -Raw | Invoke-Expression } catch {
    $falhou = $true
    if ($_.Exception.Message -notmatch 'não confiável') { throw }
} finally { Remove-Item Env:TEST_UNTRUSTED }
if (-not $falhou) { throw 'Redirecionamento não confiável deveria falhar.' }
if ((Get-FileHash -LiteralPath (Join-Path $bin 'ninho.exe') -Algorithm SHA256).Hash -cne $hashAntes) {
    throw 'O binário foi alterado no teste negativo.'
}
Write-Output 'Redirecionamento não confiável recusado sem tocar o binário.'
