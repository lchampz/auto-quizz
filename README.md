Automação de quizzes com Puppeteer

Como executar com o template local (pasta `template-site`):

```bash
TEMPLATE=1 TEMPLATE_DIR="$(pwd)/template-site" HEADLESS=1 npm start
```

Como executar no site real:

```bash
BASE_URL="https://hacksplaining.com" HEADLESS=1 npm start
```

Exportação de respostas:

- O script salva um arquivo JSON com as respostas corretas por lição em `answers-<timestamp>.json` no diretório atual.
- Personalize com `OUTPUT_DIR` e `OUTPUT_FILE`.

Variáveis de ambiente úteis:

- `TEMPLATE=1` ativa o modo do template local
- `TEMPLATE_DIR` caminho para a pasta `template-site`
- `BASE_URL` base do site real
- `HEADLESS=0` para ver o navegador
- `OUTPUT_DIR` diretório de saída do JSON
- `OUTPUT_FILE` nome do arquivo de saída
