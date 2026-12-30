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
pub struct Log(Arc<Mutex<Option<File>>>);

impl Log {
    pub fn novo(path: &Path) -> io::Result<Self> {
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        Ok(Self(Arc::new(Mutex::new(Some(options.open(path)?)))))
    }

    pub fn registrar(&self, evento: Evento) {
        let registro = Registro {
            unix_secs: SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_secs(),
            evento,
        };
        if let Ok(mut file) = self.0.lock()
            && let Some(out) = &mut *file
            && serde_json::to_writer(&mut *out, &registro)
                .and_then(|()| out.write_all(b"\n").map_err(serde_json::Error::io))
                .is_err()
        {
            *file = None;
        }
    }

    pub fn falhou(&self) -> bool {
        self.0.lock().map_or(true, |file| file.is_none())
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
    let mut dados = String::new();
    File::open(path)?
        .take(MAX_LOG_BYTES + 1)
        .read_to_string(&mut dados)?;
    if dados.len() as u64 > MAX_LOG_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "o log excede 1 MiB",
        ));
    }
    let mut ultimo = None;
    for linha in dados.lines() {
        let registro: Registro = serde_json::from_str(linha)
            .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "formato de log inválido"))?;
        if let Some(descricao) = registro.evento.descricao() {
            ultimo = Some(descricao);
        }
    }
    Ok(ultimo)
}
