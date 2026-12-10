# Web Scraping Challenge

API REST que autentica em [Quotes to Scrape](https://quotes.toscrape.com/), percorre a paginação e persiste citações, autores e tags em SQLite.

## Tecnologias e arquitetura

- Node.js 22, JavaScript ESM e Fastify 5.
- `fetch` nativo com `tough-cookie` para manter a sessão autenticada e `htmlparser2` com `css-select` para ler o HTML.
- SQLite com `better-sqlite3`; os dados são normalizados em autores, citações, tags e uma relação muitos-para-muitos.
- Swagger UI em `/docs` e testes com `node:test`.
- A API registra cada coleta antes de enfileirá-la. Um worker serial em background processa as coletas sem manter a requisição HTTP aberta.

O fluxo está separado entre rotas HTTP, fila de execução, scraper/parser e repositório SQLite. Essa estrutura mantém a lógica de extração independente da API e facilita testar os fluxos sem acessar a plataforma real.

## Pré-requisitos

- Node.js 22 ou superior e npm.
- Docker com Docker Compose (opcional, para executar em contêiner).
- Acesso à rede para acessar Quotes to Scrape durante uma coleta real.

## Configuração e execução local

```bash
cd web-scraping
cp .env.example .env
```

Preencha `SCRAPER_USERNAME` e `SCRAPER_PASSWORD` no `.env` com credenciais fictícias aceitas pelo site de testes. As credenciais não são obrigatórias para iniciar a API; sem elas, uma execução de scraping será registrada como falha. Nunca versione o arquivo `.env`.

```bash
npm ci
npm start
```

A API ficará disponível em `http://localhost:3000`; a documentação interativa fica em `http://localhost:3000/docs`. Para desenvolvimento com reinício automático, use `npm run dev`.

## Execução com Docker Compose

```bash
cd web-scraping
cp .env.example .env
# Configure SCRAPER_USERNAME e SCRAPER_PASSWORD no .env
docker compose up --build
```

O serviço expõe a API na porta 3000 e mantém o arquivo SQLite em um volume Docker nomeado. O health check consulta `/health`.

## Variáveis de ambiente

| Variável | Padrão | Descrição |
| --- | --- | --- |
| `HOST` | `0.0.0.0` | Interface de rede da API. |
| `PORT` | `3000` | Porta HTTP. |
| `DB_PATH` | `./data/scraper.sqlite` | Caminho do banco SQLite. |
| `SCRAPER_BASE_URL` | `https://quotes.toscrape.com` | URL base da plataforma. |
| `SCRAPER_USERNAME` | vazio | Usuário de teste; necessário para iniciar scraping. |
| `SCRAPER_PASSWORD` | vazio | Senha de teste; necessário para iniciar scraping. |
| `SCRAPER_TIMEOUT_MS` | `10000` | Timeout de cada requisição externa. |
| `SCRAPER_RETRIES` | `3` | Número máximo de retries para erros transitórios. |
| `SCRAPER_DELAY_MS` | `250` | Intervalo entre páginas. |
| `LOG_LEVEL` | `info` | Nível dos logs estruturados. |

Tokens CSRF e cookies são obtidos em cada execução e mantidos na sessão do scraper; nenhum deles é configurado manualmente. Senhas, cookies e tokens não são registrados nos logs.

## API

### Iniciar uma coleta

```bash
curl -X POST http://localhost:3000/scraping
```

Resposta `202 Accepted`:

```json
{
  "id": "9a75dc85-9d36-48cc-8f4f-e0cad3c27b28",
  "status": "queued",
  "statusUrl": "/scraping/9a75dc85-9d36-48cc-8f4f-e0cad3c27b28"
}
```

### Consultar o status

```bash
curl http://localhost:3000/scraping/9a75dc85-9d36-48cc-8f4f-e0cad3c27b28
```

O status será `queued`, `running`, `completed` ou `failed`. O recurso inclui início e término, páginas processadas e registros encontrados e gravados. Ao finalizar, o campo `errors` inclui as falhas que motivaram novas tentativas e, quando houver, o erro que encerrou a execução. Uma coleta que se recupera de uma falha mantém o status `completed`.

### Consultar citações

```bash
curl 'http://localhost:3000/quotes?page=1&limit=20&author=Einstein&tag=thinking&q=world&sort=author&order=asc'
curl http://localhost:3000/quotes/1
curl http://localhost:3000/health
```

`GET /quotes` aceita:

- `page`: página, começando em 1 (padrão 1).
- `limit`: registros por página, entre 1 e 100 (padrão 20).
- `author`: busca parcial sem distinção de caixa.
- `tag`: nome exato da tag, sem distinção de caixa.
- `q`: busca parcial no texto da citação ou nome do autor.
- `sort`: `collectedAt`, `author` ou `text` (padrão `collectedAt`).
- `order`: `asc` ou `desc` (padrão `desc`).

Os filtros por autor e tag e a busca textual preservam os acentos, ignoram diferenças de caixa e aceitam formas Unicode equivalentes.

Parâmetros inválidos retornam `400`; IDs inexistentes retornam `404`. `/health` também verifica a conexão com SQLite e responde `503` caso o banco não esteja disponível.

## Persistência e coleta

Citações são deduplicadas por hash do texto e autor normalizados. As tags são atualizadas em cada coleta, e cada citação preserva `firstCollectedAt` e atualiza `lastUpdatedAt`/`collectedAt`. A URL do Goodreads é coletada do HTML de cada citação. Em bancos criados com a versão anterior, os links do Goodreads são preenchidos na próxima coleta autenticada.

O scraper lê o formulário de login para obter o token CSRF, envia as credenciais e verifica a sessão autenticada em cada página. A paginação segue o link `Next` e registra as URLs efetivas já visitadas. Se o próximo link voltar a uma página processada, a execução termina com `PAGINATION_LOOP`. Falhas transitórias de rede e respostas HTTP 429/5xx recebem novas tentativas limitadas. A perda da sessão, respostas inválidas e alterações na estrutura HTML encerram a execução com erro registrado.

Cada página e seus contadores são gravados em uma transação. Se a gravação falhar, o status indica falha e os contadores distinguem as citações encontradas das já gravadas.

## Testes

```bash
npm test
npm run test:coverage
```

Os testes usam fixtures e um servidor HTTP local simulado. Eles cobrem autenticação/CSRF/cookies, extração, paginação, retries, deduplicação, persistência, filtros, validação dos parâmetros, execução em background e endpoints. Nenhum teste depende da disponibilidade do site externo.

## Limitações e melhorias futuras

- O worker e a fila ficam na memória do processo. Coletas são serializadas enquanto a aplicação está ativa; execuções pendentes durante um reinício são marcadas como falhas e não são retomadas automaticamente.
- O estado persistido das execuções e os dados coletados ficam em SQLite. Para múltiplas réplicas ou maior volume, uma fila externa e um banco servidor podem ser adicionados.
- Seletores HTML dependem da estrutura pública do site. Se ela mudar, a execução falha com erro explícito para evitar registrar uma coleta vazia como sucesso.
- Agendamento periódico e métricas/dashboards não estão incluídos nesta versão.
