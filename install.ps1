param(
    [string]$Version,
    [switch]$NoPath
)

& {
    $ErrorActionPreference = 'Stop'
    $architecture = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture
    if ($env:OS -ne 'Windows_NT' -or $architecture -ne 'X64') {
        throw 'O instalador do ninho suporta apenas Windows x64.'
    }

    $repository = 'soaresfellipe/ninho'
    $tag = $Version
    if (-not $tag) {
        $release = Invoke-WebRequest -UseBasicParsing -Uri "https://api.github.com/repos/$repository/releases/latest"
        $tag = ($release.Content | ConvertFrom-Json).tag_name
    } elseif (-not $tag.StartsWith('v')) {
        $tag = "v$tag"
    }
    if ($tag -cnotmatch '\Av[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?\z') {
        throw 'Versão inválida. Informe uma tag no formato vX.Y.Z.'
    }

    $base = "https://github.com/$repository/releases/download/$tag"
    $asset = 'ninho-x86_64-pc-windows-msvc.zip'
    $bin = Join-Path $env:LOCALAPPDATA 'ninho\bin'
    $stage = Join-Path $bin ([Guid]::NewGuid().ToString())
    New-Item -ItemType Directory -Path $stage -Force | Out-Null
    try {
        $archive = Join-Path $stage $asset
        $sums = Join-Path $stage 'SHA256SUMS'
        Invoke-WebRequest -UseBasicParsing -Uri "$base/SHA256SUMS" -OutFile $sums
        $hashes = @(Get-Content -LiteralPath $sums | ForEach-Object {
            $hash, $name = $_ -split '\s+', 2
            if ($name -and $name.TrimStart().TrimStart('*') -ceq $asset) { $hash }
        })
        if ($hashes.Count -ne 1 -or $hashes[0] -notmatch '\A[0-9a-f]{64}\z') {
            throw 'SHA256SUMS não contém um checksum único e válido para este binário.'
        }
        Invoke-WebRequest -UseBasicParsing -Uri "$base/$asset" -OutFile $archive
        if ((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ne $hashes[0]) {
            throw "Checksum SHA-256 não confere para $asset."
        }

        Expand-Archive -LiteralPath $archive -DestinationPath $stage
        Move-Item -LiteralPath (Join-Path $stage 'ninho.exe') -Destination (Join-Path $bin 'ninho.exe') -Force
    } finally {
        Remove-Item -LiteralPath $stage -Recurse -Force
    }

    if (-not $NoPath) {
        $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
        if ($bin -notin ($userPath -split ';')) {
            $newPath = if ($userPath) { "$bin;$userPath" } else { $bin }
            [Environment]::SetEnvironmentVariable('Path', $newPath, 'User')
        }
        if ($bin -notin ($env:Path -split ';')) {
            $env:Path = "$bin;$env:Path"
        }
    }
    Write-Output "Ninho $tag instalado em $bin."
}
