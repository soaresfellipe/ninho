use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use crate::client::{
    CancelToken, ClientError, Completion, LlmClient, ResponsesRequest, StreamEvent,
};

const MAX_LOG_BYTES: u64 = 1024 * 1024;

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Evento {
    Inicio,
    ConfiguracaoInvalida,
    ChaveAusente,
    PromptVazio,
    RespostaVazia,
    Sucesso,
    Cancelado,
    AcessoNaoAutorizado,
    AcessoProibido,
    LimiteDaApi,
    RequisicaoInvalida,
    FalhaDoServidor,
    FalhaDeRede,
    ErroDaApi,
    ErroDeProtocolo,
}

impl Evento {
    fn erro(error: &ClientError) -> Self {
        match error {
            ClientError::MissingApiKey => Self::ChaveAusente,
            ClientError::InvalidConfig(_) => Self::ConfiguracaoInvalida,
            ClientError::Cancelled => Self::Cancelado,
            ClientError::Unauthorized { .. } => Self::AcessoNaoAutorizado,
            ClientError::Forbidden { .. } => Self::AcessoProibido,
            ClientError::RateLimited { .. } => Self::LimiteDaApi,
            ClientError::InvalidRequest { .. } => Self::RequisicaoInvalida,
            ClientError::Server { .. } => Self::FalhaDoServidor,
            ClientError::Network { .. } => Self::FalhaDeRede,
            ClientError::Api { .. } => Self::ErroDaApi,
            ClientError::Protocol(_) => Self::ErroDeProtocolo,
        }
    }

    fn descricao(self) -> Option<&'static str> {
        Some(match self {
            Self::Inicio | Self::Sucesso | Self::Cancelado => return None,
            Self::ConfiguracaoInvalida => "Configuração inválida",
            Self::ChaveAusente => "Chave da API ausente",
            Self::PromptVazio => "Prompt vazio no modo não interativo",
            Self::RespostaVazia => "Resposta sem texto",
            Self::AcessoNaoAutorizado => "Credencial recusada pela API (401)",
            Self::AcessoProibido => "Acesso proibido pela API (403)",
            Self::LimiteDaApi => "Limite de requisições da API (429)",
            Self::RequisicaoInvalida => "Requisição rejeitada pela API",
            Self::FalhaDoServidor => "Falha do servidor da API",
            Self::FalhaDeRede => "Falha de comunicação com a API",
            Self::ErroDaApi => "Erro informado pelo provedor da API",
            Self::ErroDeProtocolo => "Resposta incompleta ou inválida",
        })
    }
}

#[derive(Serialize, Deserialize)]
struct Registro {
    unix_secs: u64,
    evento: Evento,
}

#[derive(Clone)]
pub struct Log(Arc<Mutex<Gravacao>>);

enum Gravacao {
    Ativa { arquivo: File, bytes: u64 },
    Limite,
    Falha,
}

impl Log {
    pub fn novo(path: &Path) -> io::Result<Self> {
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        Ok(Self(Arc::new(Mutex::new(Gravacao::Ativa {
            arquivo: options.open(path)?,
            bytes: 0,
        }))))
    }

    pub fn registrar(&self, evento: Evento) {
        let registro = Registro {
            unix_secs: SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_secs(),
            evento,
        };
        let Ok(mut gravacao) = self.0.lock() else {
            return;
        };
        let Gravacao::Ativa { arquivo, bytes } = &mut *gravacao else {
            return;
        };
        let Ok(mut linha) = serde_json::to_vec(&registro) else {
            *gravacao = Gravacao::Falha;
            return;
        };
        linha.push(b'\n');
        let total = *bytes + linha.len() as u64;
        if total > MAX_LOG_BYTES {
            *gravacao = Gravacao::Limite;
        } else if arquivo.write_all(&linha).is_err() {
            let _ = arquivo.set_len(*bytes);
            *gravacao = Gravacao::Falha;
        } else {
            *bytes = total;
        }
    }

    pub fn aviso(&self) -> Option<&'static str> {
        match self.0.lock().as_deref() {
            Ok(Gravacao::Ativa { .. }) => None,
            Ok(Gravacao::Limite) => Some("log de diagnóstico atingiu o limite de 1 MiB."),
            Ok(Gravacao::Falha) | Err(_) => {
                Some("não foi possível continuar gravando o log de diagnóstico.")
            }
        }
    }
}

pub struct ClienteComLog<C>(pub C, pub Log);

impl<C: LlmClient> LlmClient for ClienteComLog<C> {
    fn stream_response(
        &self,
        request: &ResponsesRequest,
        on_event: &mut dyn FnMut(StreamEvent<'_>),
    ) -> Result<Completion, ClientError> {
        let result = self.0.stream_response(request, on_event);
        self.1.registrar(
            result
                .as_ref()
                .map_or_else(Evento::erro, |_| Evento::Sucesso),
        );
        result
    }

    fn stream_response_cancellable(
        &self,
        request: &ResponsesRequest,
        on_event: &mut dyn FnMut(StreamEvent<'_>),
        cancel: &CancelToken,
    ) -> Result<Completion, ClientError> {
        let result = self
            .0
            .stream_response_cancellable(request, on_event, cancel);
        self.1.registrar(
            result
                .as_ref()
                .map_or_else(Evento::erro, |_| Evento::Sucesso),
        );
        result
    }
}

pub fn rascunho(path: Option<&Path>) -> io::Result<String> {
    let erro = match path {
        Some(path) => ultimo_erro(path)?,
        None => None,
    }
    .unwrap_or("Não identificado; descreva abaixo sem incluir dados privados.");
    Ok(format!(
        "## Problema\n\n{erro}\n\n\
         - Versão do ninho que gera este rascunho: `{}`\n\
         - Sistema deste terminal: `{}` / `{}`\n\n\
         ## Passos para reproduzir com dados fictícios\n\n\
         <!-- Descreva os passos, o resultado obtido e o que você esperava. -->\n",
        env!("CARGO_PKG_VERSION"),
        std::env::consts::OS,
        std::env::consts::ARCH,
    ))
}

fn ultimo_erro(path: &Path) -> io::Result<Option<&'static str>> {
    if !fs::metadata(path)?.is_file() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "o log precisa ser um arquivo regular",
        ));
    }
    let mut dados = Vec::new();
    File::open(path)?
        .take(MAX_LOG_BYTES + 1)
        .read_to_end(&mut dados)?;
    if dados.len() as u64 > MAX_LOG_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "o log excede 1 MiB",
        ));
    }
    let mut ultimo = None;
    for (indice, linha) in dados.split_inclusive(|&byte| byte == b'\n').enumerate() {
        let registro: Registro = match serde_json::from_slice(linha) {
            Ok(registro) => registro,
            Err(_) if indice > 0 && !linha.ends_with(b"\n") => break,
            Err(_) => {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "formato de log inválido",
                ));
            }
        };
        if let Some(descricao) = registro.evento.descricao() {
            ultimo = Some(descricao);
        }
    }
    Ok(ultimo)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gravacao_para_no_limite_sem_cortar_linhas() {
        let dir = tempfile::tempdir().unwrap();
        let caminho = dir.path().join("diagnostico.log");
        let log = Log::novo(&caminho).unwrap();
        log.registrar(Evento::FalhaDeRede);
        for _ in 0..30_000 {
            log.registrar(Evento::AcessoNaoAutorizado);
        }
        assert_eq!(
            log.aviso(),
            Some("log de diagnóstico atingiu o limite de 1 MiB.")
        );
        let dados = fs::read(&caminho).unwrap();
        assert!(dados.len() as u64 <= MAX_LOG_BYTES);
        assert!(dados.len() as u64 >= MAX_LOG_BYTES - 100);
        assert!(dados.ends_with(b"\n"));
        assert_eq!(
            ultimo_erro(&caminho).unwrap(),
            Some("Credencial recusada pela API (401)")
        );
        log.registrar(Evento::FalhaDeRede);
        assert_eq!(fs::read(&caminho).unwrap(), dados);
    }

    #[test]
    fn leitura_so_tolera_ultima_linha_truncada_com_prefixo_valido() {
        let dir = tempfile::tempdir().unwrap();
        let caminho = dir.path().join("diagnostico.log");
        let registro = b"{\"unix_secs\":1,\"evento\":\"falha_de_rede\"}\n";
        fs::write(
            &caminho,
            [registro.as_slice(), b"{\"unix_secs\":2,\"evento\":\"\xC3"].concat(),
        )
        .unwrap();
        assert_eq!(
            ultimo_erro(&caminho).unwrap(),
            Some("Falha de comunicação com a API")
        );

        for dados in [
            b"{\"unix_secs\":".as_slice(),
            [registro.as_slice(), b"{\"unix_secs\":\n"]
                .concat()
                .as_slice(),
            [registro.as_slice(), b"invalido\n", registro]
                .concat()
                .as_slice(),
        ] {
            fs::write(&caminho, dados).unwrap();
            assert_eq!(
                ultimo_erro(&caminho).unwrap_err().kind(),
                io::ErrorKind::InvalidData
            );
        }
    }
}
