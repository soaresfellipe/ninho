param(
    [string]$Version,
    [switch]$NoPath
)

& {
    $ErrorActionPreference = 'Stop'

    # Origens confiáveis: HTTPS e um destes hosts em cada salto de Get-DoGitHub.
    $hostsConfiaveis = @(
        'github.com', 'api.github.com', 'objects.githubusercontent.com',
        'release-assets.githubusercontent.com'
    )

    # Baixa seguindo no máximo cinco redirecionamentos, provando a origem
    # confiável em cada salto antes da requisição seguinte.
    function Get-DoGitHub {
        param([string]$Uri, [string]$OutFile)
        $url = [Uri]$Uri
        foreach ($salto in 1..5) {
            if ($url.Scheme -ne 'https' -or $hostsConfiaveis -notcontains $url.Host) {
                throw "Origem não confiável: $url"
            }
            $eapAnterior = $ErrorActionPreference
            # Sem -OutFile: a partir do PowerShell 7.7, -OutFile faz o
            # Invoke-WebRequest não devolver a resposta. E com 'Stop', o
            # redirecionamento excedido vira uma exceção sem resposta; sob
            # 'SilentlyContinue', o 302 volta com código e Location intactos.
            $ErrorActionPreference = 'SilentlyContinue'
            try {
                $resposta = Invoke-WebRequest -UseBasicParsing -Uri $url `
                    -MaximumRedirection 0 -SkipHttpErrorCheck
            } catch {
                $resposta = $_.Exception.Response
                if ($null -eq $resposta) { throw }
            } finally {
                $ErrorActionPreference = $eapAnterior
            }
            $codigo = [int]$resposta.StatusCode
            if ($codigo -ge 300 -and $codigo -le 399) {
                if ($salto -eq 5) { throw 'Excesso de redirecionamentos.' }
                $location = $resposta.Headers.Location
                if (-not $location) { $location = $resposta.Headers['Location'] }
                if (-not $location) { throw 'Redirecionamento sem cabeçalho Location.' }
                if ($location -is [Array]) { $location = $location[0] }
                $url = if ($location -is [Uri] -and $location.IsAbsoluteUri) {
                    $location
                } else {
                    [Uri]::new($url, [string]$location)
                }
                continue
            }
            if ($codigo -lt 200 -or $codigo -gt 299) {
                throw "Resposta inesperada do GitHub (HTTP $codigo)."
            }
            $conteudo = $resposta.Content
            if ($conteudo -is [string]) {
                $conteudo = [Text.Encoding]::UTF8.GetBytes($conteudo)
            }
            [IO.File]::WriteAllBytes($OutFile, $conteudo)
            return
        }
    }
    $architecture = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture
    if ($env:OS -ne 'Windows_NT' -or $architecture -ne 'X64') {
        throw 'O instalador do ninho suporta apenas Windows x64.'
    }

    # Não sombreia um ninho gerenciado pelo Cargo.
    $cargoHome = if ($env:CARGO_HOME) { $env:CARGO_HOME } else { Join-Path $HOME '.cargo' }
    if (Test-Path -LiteralPath (Join-Path $cargoHome 'bin\ninho.exe')) {
        throw 'Este ninho foi instalado pelo Cargo. Atualize com `cargo install --force --git https://github.com/soaresfellipe/ninho` ou, no clone atualizado, `cargo install --force --path .`.'
    }

    $repository = 'soaresfellipe/ninho'
    $tag = $Version
    if (-not $tag) {
        $corpo = New-TemporaryFile
        try {
            Get-DoGitHub -Uri "https://api.github.com/repos/$repository/releases/latest" -OutFile $corpo
            $tag = (Get-Content -LiteralPath $corpo -Raw | ConvertFrom-Json).tag_name
        } finally {
            Remove-Item -LiteralPath $corpo -ErrorAction SilentlyContinue
        }
        if (-not $tag) { throw 'Nenhuma versão pública encontrada no GitHub Releases.' }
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
        Get-DoGitHub -Uri "$base/SHA256SUMS" -OutFile $sums
        $hashes = @(Get-Content -LiteralPath $sums | ForEach-Object {
            $hash, $name = $_ -split '\s+', 2
            if ($name -and $name.TrimStart().TrimStart('*') -ceq $asset) { $hash }
        })
        if ($hashes.Count -ne 1 -or $hashes[0] -notmatch '\A[0-9a-f]{64}\z') {
            throw 'SHA256SUMS não contém um checksum único e válido para este binário.'
        }
        Get-DoGitHub -Uri "$base/$asset" -OutFile $archive
        if ((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ne $hashes[0]) {
            throw "Checksum SHA-256 não confere para $asset."
        }

        Expand-Archive -LiteralPath $archive -DestinationPath $stage
        $destino = Join-Path $bin 'ninho.exe'
        if (Test-Path -LiteralPath $destino -PathType Container) {
            throw "O destino $destino é um diretório; libere-o para instalar o executável."
        }
        Move-Item -LiteralPath (Join-Path $stage 'ninho.exe') -Destination $destino -Force
    } finally {
        Remove-Item -LiteralPath $stage -Recurse -Force
    }

    if (-not $NoPath) {
        # Grava o valor bruto preservando o tipo do registro: o Path do usuário
        # costuma ser REG_EXPAND_SZ e gravar REG_SZ congelaria entradas %VAR%.
        $chave = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $true)
        $bruto = $chave.GetValue('Path', $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
        if ($null -eq $bruto) {
            $chave.SetValue('Path', $bin, [Microsoft.Win32.RegistryValueKind]::ExpandString)
        } elseif ($bin -notin ([string]$bruto -split ';')) {
            $chave.SetValue('Path', "$bin;$bruto", $chave.GetValueKind('Path'))
        }
        $chave.Dispose()
        if ($bin -notin ($env:Path -split ';')) {
            $env:Path = "$bin;$env:Path"
        }
    }
    Write-Output "Ninho $tag instalado em $bin."
}
