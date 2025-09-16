const puppeteer = require("puppeteer");
const fs = require("fs");
const path = require("path");

const globalResponses = new Map();

/** Utilidades **/
function ts() {
  const d = new Date();
  return d.toISOString().split("T")[1].replace("Z", "");
}
function log(...args) {
  console.log(`[${ts()}]`, ...args);
}
async function clickByText(page, selector, text) {
  const handles = await page.$$(selector);
  for (const el of handles) {
    const t = (await page.evaluate((node) => node.textContent, el)).trim();
    if (t === text) {
      await el.click();
      return true;
    }
  }
  return false;
}

function delay(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// Aguarda o primeiro seletor disponível entre vários
async function waitForAnySelector(page, selectors, opts = {}) {
  const { timeout = 15000, visible = false, slug = "unknown" } = opts;
  const start = Date.now();
  for (;;) {
    for (const sel of selectors) {
      const handle = await page.$(sel);
      if (handle) {
        if (!visible) return sel;
        const box = await handle.boundingBox();
        if (box) return sel;
      }
    }
    if (Date.now() - start > timeout) {
      // Salva HTML para debug quando dá timeout
      try {
        const html = await page.content();
        const debugFile = `debug-timeout-${slug}-${Date.now()}.html`;
        fs.writeFileSync(debugFile, html, "utf8");
        log(`HTML salvo para debug em: ${debugFile}`);

        // Também salva informações sobre seletores tentados
        const debugInfo = {
          timestamp: new Date().toISOString(),
          slug,
          selectors,
          url: page.url(),
          title: await page.title().catch(() => "unknown"),
        };
        const debugInfoFile = `debug-timeout-${slug}-${Date.now()}.json`;
        fs.writeFileSync(
          debugInfoFile,
          JSON.stringify(debugInfo, null, 2),
          "utf8"
        );
        log(`Info de debug salva em: ${debugInfoFile}`);
      } catch (debugErr) {
        log(`Erro ao salvar debug:`, debugErr.message);
      }

      // FALLBACK: Se é para "collect-answers", tenta recarregar e procurar "Start the quiz"
      if (slug === "collect-answers") {
        log(
          "FALLBACK: Timeout em collect-answers. Tentando recarregar e procurar 'Start the quiz'..."
        );
        try {
          // Usa goto em vez de reload para evitar detached frame
          const currentUrl = page.url();
          await page.goto(currentUrl, {
            waitUntil: "domcontentloaded",
            timeout: 15000,
          });
          await delay(2000);

          // Procura botão "Start" após reload
          const startFound = await page.evaluate(() => {
            const buttons = Array.from(document.querySelectorAll("button, a"));
            const startBtn = buttons.find(
              (btn) =>
                btn.textContent &&
                btn.textContent.toLowerCase().includes("start")
            );
            if (startBtn) {
              startBtn.click();
              return true;
            }
            return false;
          });

          if (startFound) {
            log(
              "FALLBACK: Encontrou e clicou em 'Start'. Aguardando navegação..."
            );
            await page
              .waitForNavigation({
                waitUntil: "domcontentloaded",
                timeout: 15000,
              })
              .catch(() => {});
            await delay(1000);
            // Tenta novamente com timeout menor
            return await waitForAnySelector(page, selectors, {
              ...opts,
              timeout: 8000,
            });
          }
        } catch (fallbackErr) {
          log(`FALLBACK falhou:`, fallbackErr.message);
        }
      }

      throw new Error(
        `Timeout esperando qualquer seletor: ${selectors.join(" | ")}`
      );
    }
    await delay(100);
  }
}

function env(name, fallback) {
  return process.env[name] && process.env[name].length > 0
    ? process.env[name]
    : fallback;
}

// Controle de debug via variável de ambiente
const isDebugMode =
  process.argv.includes("--DEBUG") || env("DEBUG", "0") === "1";

function debugLog(...args) {
  if (isDebugMode) {
    log(...args);
  }
}

// Forçar uso do site real como base
const isTemplate = false;
const baseUrl = isTemplate
  ? `file://${env("TEMPLATE_DIR", process.cwd() + "/template-site")}`
  : env("BASE_URL", "https://hacksplaining.com");

/** Seletores aproximados compartilhados no site real e no template **/
const SELECTORS = {
  // Página de lista de lições
  lessonsList: '[role="list"]',
  lessonsLinks: '[role="list"] a[href^="/lessons/"]',

  // Botões comuns
  startQuizButton: "button, a.button",
  startQuizButtonText: "Start the quiz",
  nextButton: 'button:has-text("Next Question")', // fallback manual mais abaixo

  // Lista de alternativas em uma questão
  answersList: 'ul[role="list"] li',

  // Estados visuais (Tailwind classes observadas nas capturas)
  correctContainer: ".bg-green-300",
  wrongContainer: ".bg-red-300",
};

/** Caminhos do template **/
const TEMPLATE_PATHS = {
  lessons: `${baseUrl}/lessons.html`,
  start: `${baseUrl}/start-quiz.html`,
  questions: `${baseUrl}/quiz-questions.html`,
};

function buildLessonsUrl() {
  return isTemplate ? TEMPLATE_PATHS.lessons : `${baseUrl}/lessons`;
}

function buildQuizStartUrl(slug) {
  if (isTemplate) return TEMPLATE_PATHS.start + `?lesson=${slug}`;
  return `${baseUrl}/quiz/${slug}`;
}

async function ensureGoTo(page, url) {
  log("Navegando para", url);
  await page.goto(url, { waitUntil: "domcontentloaded" });
  // Pequeno respiro para frameworks SPA aplicarem o DOM final
  await delay(120);
}

/** Autenticação **/
async function hasAuthCookie(page) {
  try {
    const cookies = await page.cookies(baseUrl);
    return cookies.some((c) => c.name.startsWith("session."));
  } catch (_) {
    return false;
  }
}

async function loginWithGithubIfCreds(page) {
  const user = env("GITHUB_USER");
  const pass = env("GITHUB_PASS");
  if (!user || !pass) return false;

  try {
    // Campos padrão do GitHub
    await page.waitForSelector("#login_field", { timeout: 15000 });
    await page.type("#login_field", user, { delay: 10 });
    await page.type("#password", pass, { delay: 10 });
    const commit = await page.$('input[name="commit"], button[name="commit"]');
    if (commit) await commit.click();

    // Aprovação de OAuth se necessário
    // Botão "Authorize" pode aparecer
    await page
      .waitForNavigation({ waitUntil: "domcontentloaded", timeout: 30000 })
      .catch(() => {});
    const authorize = await page.$(
      'button[name="authorize"], button[data-octo-click="oauth_authorization.click.authorize"]'
    );
    if (authorize) {
      await authorize.click();
      await page
        .waitForNavigation({ waitUntil: "domcontentloaded", timeout: 30000 })
        .catch(() => {});
    }
    return true;
  } catch (err) {
    console.warn(
      "Login GitHub automático falhou, caindo para login manual:",
      err.message
    );
    return false;
  }
}

async function ensureAuthenticated(page) {
  if (isTemplate) return; // não requer login no template

  if (await hasAuthCookie(page)) return;

  log("Sessão ausente. Iniciando login...");
  await ensureGoTo(page, `${baseUrl}/login`);

  const provider = env("LOGIN_PROVIDER", "github").toLowerCase();
  let clickedProvider = false;

  if (provider === "github") {
    // Tentar clicar no botão/link de GitHub
    clickedProvider = await clickByText(
      page,
      "button, a",
      "Continue with GitHub"
    );
    if (!clickedProvider) {
      const ghBtn = await page.$(
        'button[aria-label*="GitHub" i], a[href*="github" i]'
      );
      if (ghBtn) {
        await ghBtn.click();
        clickedProvider = true;
      }
    }
    await page
      .waitForNavigation({ waitUntil: "domcontentloaded", timeout: 30000 })
      .catch(() => {});
    await loginWithGithubIfCreds(page);
  } else if (provider === "google") {
    clickedProvider = await clickByText(
      page,
      "button, a",
      "Continue with Google"
    );
    if (!clickedProvider) {
      const gBtn = await page.$(
        'button[aria-label*="Google" i], a[href*="google" i]'
      );
      if (gBtn) {
        await gBtn.click();
        clickedProvider = true;
      }
    }
  } else if (provider === "email") {
    // Se o site permitir email/senha, aqui poderíamos preencher via ENV EMAIL_USER/EMAIL_PASS
    clickedProvider = await clickByText(
      page,
      "button, a",
      "Continue with Email"
    );
  }

  // Espera até o cookie de sessão aparecer (login manual ou automático)
  for (let i = 0; i < 60; i++) {
    // ~60s
    if (await hasAuthCookie(page)) {
      log("Login detectado com sucesso.");
      return;
    }
    await delay(1000);
  }

  throw new Error("Não foi possível autenticar dentro do tempo limite.");
}

/** Cookies do usuário via ENV **/
function parseUserCookiesFromEnv() {
  const parsed = [];
  let host;
  try {
    host = new URL(baseUrl).hostname;
  } catch (_) {
    host = undefined;
  }

  const json = env("COOKIES_JSON");
  if (json) {
    try {
      const arr = JSON.parse(json);
      if (Array.isArray(arr)) {
        for (const c of arr) {
          if (!c || !c.name || typeof c.value === "undefined") continue;
          parsed.push({
            name: String(c.name),
            value: String(c.value),
            domain: c.domain || host,
            path: c.path || "/",
            httpOnly: !!c.httpOnly,
            secure: typeof c.secure === "boolean" ? c.secure : true,
          });
        }
      }
    } catch (_) {
      // ignorar erro de parse
    }
  }

  const pairs = env("COOKIES_PAIRS");
  if (pairs) {
    const items = pairs
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    for (const item of items) {
      const idx = item.indexOf(":");
      if (idx <= 0) continue;
      const name = item.slice(0, idx).trim();
      const value = item.slice(idx + 1).trim();
      if (!name) continue;
      parsed.push({ name, value, domain: host, path: "/", secure: true });
    }
  }

  return parsed;
}

async function applyUserCookies(page) {
  const cookies = parseUserCookiesFromEnv();
  if (!cookies.length) return false;
  try {
    await page.setCookie(...cookies);
    return true;
  } catch (_) {
    return false;
  }
}

async function getLessonSlugs(page) {
  await ensureGoTo(page, buildLessonsUrl());
  await page.waitForSelector(SELECTORS.lessonsList, { timeout: 10000 });

  // Capturar todos os hrefs que começam com /lessons/ e marcar se o card está "Completed" ou "Passed"
  const entries = await page.$$eval(SELECTORS.lessonsLinks, (as) =>
    as
      .map((a) => {
        const href = a.getAttribute("href");
        if (!href) return null;
        const clean = href.split("?")[0].replace(/\/$/, "");
        const parts = clean.split("/").filter(Boolean);
        const i = parts.indexOf("lessons");
        const slug = parts[i + 1] || null;
        const li = a.closest("li");
        const completed = !!(
          (li && li.classList && li.classList.contains("completed")) ||
          (li && /\bCompleted\b/i.test(li.innerText || ""))
        );
        const passed = !!(
          (li && li.classList && li.classList.contains("passed")) ||
          (li && /\bPassed\b/i.test(li.innerText || ""))
        );
        return slug ? { slug, completed, passed } : null;
      })
      .filter(Boolean)
  );

  // Remover duplicados mantendo ordem (primeira ocorrência prevalece)
  const seen = new Set();
  const dedup = entries.filter((e) =>
    seen.has(e.slug) ? false : (seen.add(e.slug), true)
  );

  const toRun = dedup
    .filter((e) => !e.completed && !e.passed)
    .map((e) => e.slug);
  const skipped = dedup
    .filter((e) => e.completed || e.passed)
    .map((e) => e.slug);

  log("Lições detectadas:", dedup.length, dedup.map((e) => e.slug).join(", "));
  if (skipped.length)
    log(
      "Lições já completadas/passed (puladas):",
      skipped.length,
      skipped.join(", ")
    );
  log("Lições a executar:", toRun.length, toRun.join(", "));
  return toRun;
}

async function startQuiz(page, slug) {
  const url = buildQuizStartUrl(slug);
  log(`Iniciando quiz para lição: ${slug}`);
  await ensureGoTo(page, url);

  if (isTemplate) {
    // No template, a página de start possui um botão "Start the quiz" que leva a quiz-questions.html
    await page.waitForSelector("button", { timeout: 8000 });
    const clicked = await clickByText(page, "button", "Start the quiz");
    if (!clicked) {
      // fallback: clicar no primeiro botão
      const firstBtn = (await page.$$("button"))[0];
      if (firstBtn) await firstBtn.click();
    }
    await ensureGoTo(page, TEMPLATE_PATHS.questions + `?lesson=${slug}`);
    return;
  }

  // Site real: aguarda e clica no botão "Start the quiz"
  log(`Aguardando botão "Start the quiz" para ${slug}...`);
  const hasStartButton = await waitForStartQuizButton(page, 15000);

  if (hasStartButton) {
    log(`Clicando em "Start the quiz" para ${slug}...`);
    const clicked = await clickByText(page, "button, a", "Start the quiz");
    if (!clicked) {
      // Fallback: procura por qualquer botão com "Start"
      const startButtons = await page.$$("button");
      for (const btn of startButtons) {
        const text = await page.evaluate((node) => node.textContent, btn);
        if (/\bStart\b/i.test(text)) {
          await btn.click();
          break;
        }
      }
    }

    // Aguarda navegação para a página do quiz
    await page
      .waitForNavigation({ waitUntil: "domcontentloaded", timeout: 15000 })
      .catch(() => {});

    log(`Navegação concluída para quiz de ${slug}. Aguardando alternativas...`);

    // Aguarda as alternativas ficarem disponíveis
    await waitForAnySelector(
      page,
      [
        SELECTORS.answersList,
        "ul li button",
        "ul li",
        '[role="list"] [role="listitem"]',
      ],
      { timeout: 15000, slug }
    );
  } else {
    log(
      `Botão "Start the quiz" não encontrado para ${slug}, tentando fluxo direto...`
    );
    // Fallback: tenta encontrar alternativas diretamente
    try {
      await waitForAnySelector(
        page,
        [
          SELECTORS.answersList,
          "ul li button",
          "ul li",
          '[role="list"] [role="listitem"]',
        ],
        { timeout: 10000, slug }
      );
    } catch (err) {
      log(`Erro ao aguardar alternativas para ${slug}:`, err.message);
      throw err;
    }
  }
}

async function collectQuestionAnswerTexts(page) {
  // Aguarda renderização de alternativas (resiliente a variações)
  const answersCandidates = [
    SELECTORS.answersList,
    "ul li button",
    "ul li",
    '[role="list"] [role="listitem"]',
  ];
  await waitForAnySelector(page, answersCandidates, {
    timeout: 15000,
    slug: "collect-answers",
  });

  // Captura o enunciado da questão ANTES de clicar na primeira resposta
  const questionText = await page.evaluate(() => {
    // Primeiro, tenta o seletor específico baseado na imagem: blockquote p
    const blockquoteP = document.querySelector("blockquote p");
    if (
      blockquoteP &&
      blockquoteP.textContent &&
      blockquoteP.textContent.trim().length > 10
    ) {
      return blockquoteP.textContent.trim();
    }

    // Procura por diferentes seletores possíveis para o enunciado
    const questionSelectors = [
      "blockquote p",
      "blockquote",
      "h1",
      "h2",
      "h3",
      "h4",
      '[data-testid="question"]',
      ".question",
      ".quiz-question",
      "p:first-of-type",
    ];

    for (const selector of questionSelectors) {
      const element = document.querySelector(selector);
      if (
        element &&
        element.textContent &&
        element.textContent.trim().length > 10
      ) {
        return element.textContent.trim();
      }
    }

    // Fallback: procura por qualquer texto que contenha "?" e tenha mais de 10 caracteres
    const allElements = document.querySelectorAll("*");
    for (const element of allElements) {
      const text = element.textContent;
      if (
        text &&
        text.includes("?") &&
        text.trim().length > 10 &&
        text.trim().length < 500
      ) {
        return text.trim();
      }
    }

    return null;
  });

  debugLog("Enunciado capturado:", questionText || "Não encontrado");

  // Verifica se estamos na página de "Failed" com "Try again"
  const isFailedPage = await page.evaluate(() => {
    const bodyText = document.body ? document.body.innerText : "";
    return /\bFailed:\s*/i.test(bodyText) && /\bTry again\b/i.test(bodyText);
  });

  if (isFailedPage) {
    log("Página de falha detectada. Clicando em 'Try again'...");
    const clicked = await clickTryAgain(page);
    if (clicked) {
      await page
        .waitForNavigation({ waitUntil: "domcontentloaded", timeout: 15000 })
        .catch(() => {});
      // Recursivamente tenta novamente após clicar em "Try again"
      return await collectQuestionAnswerTexts(page);
    }
  }

  // Fallback: se não encontrou alternativas após 10s, recarrega e procura "Start the quiz"
  let items = await page.$$(SELECTORS.answersList);
  if (!items || items.length === 0) {
    items = await page.$$("ul li");
  }

  if (!items || items.length === 0) {
    log(
      "Fallback: Não encontrou alternativas. Recarregando página e procurando 'Start the quiz'..."
    );
    await page.reload({ waitUntil: "domcontentloaded", timeout: 15000 });
    await delay(2000);

    // Procura botão "Start the quiz" após reload usando diferentes estratégias
    const startButton = await page.evaluate(() => {
      // Procura por botões com texto "Start"
      const buttons = Array.from(document.querySelectorAll("button, a"));
      const startBtn = buttons.find(
        (btn) =>
          btn.textContent && btn.textContent.toLowerCase().includes("start")
      );
      if (startBtn) {
        startBtn.click();
        return true;
      }
      return false;
    });

    if (startButton) {
      log("Fallback: Clicou em botão 'Start' por texto. Aguardando...");
      await page
        .waitForNavigation({ waitUntil: "domcontentloaded", timeout: 15000 })
        .catch(() => {});
      await delay(1000);
      return await collectQuestionAnswerTexts(page);
    }
  }
  // Clique na primeira resposta ANTES de capturar o enunciado
  const firstAnswer = items[0];
  if (firstAnswer) await firstAnswer.click();

  // Aguarda feedback visual
  await delay(120);

  // Captura o texto da alternativa correta (verde)
  const correctText = await page.evaluate((sel) => {
    const green = document.querySelector(sel);
    if (!green) return null;
    const textNode = green.querySelector("span, div, p") || green;
    return (textNode.textContent || "").trim();
  }, SELECTORS.correctContainer);

  // Também captura texto da errada (vermelho) — útil para debug
  const wrongText = await page.evaluate((sel) => {
    const red = document.querySelector(sel);
    if (!red) return null;
    const textNode = red.querySelector("span, div, p") || red;
    return (textNode.textContent || "").trim();
  }, SELECTORS.wrongContainer);

  return { questionText, correctText, wrongText };
}

async function goNext(page) {
  // Tenta um botão explícito por texto
  const labels = ["Next Question", "Next", "Continue", "Next »", "Next →"];
  for (const label of labels) {
    if (await clickByText(page, "button, a", label)) return true;
  }
  // Fallback: procura um botão depois do bloco de explicação
  const buttons = await page.$$("button, a[role=button]");
  if (buttons.length > 0) {
    await buttons[buttons.length - 1].click();
    return true;
  }
  return false;
}

async function answerWithText(page, text) {
  const answersCandidates = [
    SELECTORS.answersList,
    "ul li button",
    "ul li",
    '[role="list"] [role="listitem"]',
  ];
  await waitForAnySelector(page, answersCandidates, {
    timeout: 15000,
    slug: "answer-text",
  });

  debugLog(`🔍 Procurando resposta: "${text.substring(0, 70)}..."`);

  // Primeiro, tenta encontrar exatamente
  let handles = await page.$$(SELECTORS.answersList);
  if (!handles || handles.length === 0) {
    handles = await page.$$("ul li");
  }

  debugLog(`📋 Encontradas ${handles.length} alternativas na página`);

  // Lista todas as alternativas disponíveis para debug
  for (let i = 0; i < handles.length; i++) {
    const altText = await page.evaluate((node) => node.textContent, handles[i]);
    debugLog(`  Alternativa ${i + 1}: "${altText.trim().substring(0, 70)}..."`);
  }

  // Tenta encontrar a resposta exata
  for (const el of handles) {
    const elText = (await page.evaluate((node) => node.textContent, el)).trim();
    if (elText === text.trim()) {
      debugLog(`✅ Encontrada resposta exata! Clicando...`);
      await el.click();
      return true;
    }
  }

  // Tenta encontrar por similaridade (includes)
  for (const el of handles) {
    const elText = (await page.evaluate((node) => node.textContent, el)).trim();
    if (elText.includes(text.trim()) || text.trim().includes(elText)) {
      debugLog(`✅ Encontrada resposta por similaridade! Clicando...`);
      await el.click();
      return true;
    }
  }

  // Fallback: clica na primeira alternativa se não encontrou
  log(
    `⚠️ Resposta não encontrada. Clicando na primeira alternativa como fallback.`
  );
  if (handles.length > 0) {
    await handles[0].click();
    return true;
  }

  return false;
}

// Detecta se estamos na página intermediária de "Start the quiz" e clica se necessário
async function handleIntermediateStartPage(page, slug) {
  try {
    // Verifica se há o texto "Start the quiz" na página
    const hasStartButton = await page.evaluate(() => {
      const buttons = Array.from(document.querySelectorAll("button, a"));
      return buttons.some((btn) =>
        /\bStart the quiz\b/i.test(btn.textContent || "")
      );
    });

    if (hasStartButton) {
      log(
        `Página intermediária detectada para ${slug}. Clicando em "Start the quiz"...`
      );
      const clicked = await clickByText(page, "button, a", "Start the quiz");
      if (!clicked) {
        // Fallback: procura por qualquer botão com "Start"
        const startButtons = await page.$$("button");
        for (const btn of startButtons) {
          const text = await page.evaluate((node) => node.textContent, btn);
          if (/\bStart\b/i.test(text)) {
            await btn.click();
            break;
          }
        }
      }

      // Aguarda navegação para a página do quiz
      await page
        .waitForNavigation({ waitUntil: "domcontentloaded", timeout: 15000 })
        .catch(() => {});

      // Aguarda as alternativas ficarem disponíveis
      await waitForAnySelector(
        page,
        [
          SELECTORS.answersList,
          "ul li button",
          "ul li",
          '[role="list"] [role="listitem"]',
        ],
        { timeout: 15000, slug }
      );

      return true;
    }
    return false;
  } catch (err) {
    log(`Erro ao lidar com página intermediária para ${slug}:`, err.message);
    return false;
  }
}

// Aguarda especificamente o botão "Start the quiz" estar disponível
async function waitForStartQuizButton(page, timeout = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const hasButton = await page.evaluate(() => {
      const buttons = Array.from(document.querySelectorAll("button, a"));
      return buttons.some((btn) =>
        /\bStart the quiz\b/i.test(btn.textContent || "")
      );
    });
    if (hasButton) return true;
    await delay(200);
  }
  return false;
}

// Detecta se estamos na tela de sucesso "Passed" com "Congratulations"
async function isPassedScreen(page) {
  try {
    const bodyText = document.body ? document.body.innerText : "";
    return (
      /\bPassed:\s*/i.test(bodyText) && /\bCongratulations/i.test(bodyText)
    );
  } catch (_) {
    return false;
  }
}

// Fallback robusto para clicar no botão "Try again"
async function clickTryAgain(page) {
  // Tenta por textos comuns
  const variants = [
    "Try again",
    "Try Again",
    "Try again →",
    "Try Again →",
    "Try again >",
    "Tentar novamente",
    "Try again\n",
  ];
  for (const v of variants) {
    if (await clickByText(page, "button, a", v)) return true;
  }
  // Heurística: procurar elemento com texto que contenha "try again"
  const handle = await page.$x(
    "//*[self::button or self::a][contains(translate(normalize-space(text()), 'TRY AGAIN', 'try again'), 'try again')]"
  );
  if (handle && handle[0]) {
    await handle[0].click();
    return true;
  }
  // Fallback por classe indigo (observada no site)
  const cls = await page.$(
    "button.rounded-md.bg-indigo-600, a.rounded-md.bg-indigo-600"
  );
  if (cls) {
    await cls.click();
    return true;
  }
  return false;
}

async function runQuizLearningThenPerfect(page, slug, correctAnswersByLesson) {
  await startQuiz(page, slug);

  log(
    `🔄 Iniciando quiz inteligente para ${slug} com ${globalResponses.size} respostas já conhecidas`
  );

  // Loop principal: para cada questão, verifica se já conhecemos a resposta
  for (let i = 0; i < 20; i++) {
    log(`🎯 Processando - Lição ${slug} | Questão ${i + 1}`);

    // Verifica se já estamos na tela de sucesso "Passed"
    const isPassed = await page.evaluate(isPassedScreen);
    if (isPassed) {
      log(
        `✅ Tela de sucesso "Passed" detectada para ${slug}! Lição completada.`
      );
      return true; // Indica que a lição foi completada com sucesso
    }

    // Captura o enunciado atual
    const currentQuestionText = await page.evaluate(() => {
      // Primeiro, tenta o seletor específico baseado na imagem: blockquote p
      const blockquoteP = document.querySelector("blockquote p");
      if (
        blockquoteP &&
        blockquoteP.textContent &&
        blockquoteP.textContent.trim().length > 10
      ) {
        return blockquoteP.textContent.trim();
      }

      const questionSelectors = [
        "blockquote p",
        "blockquote",
        "h1",
        "h2",
        "h3",
        "h4",
        '[data-testid="question"]',
        ".question",
        ".quiz-question",
        "p:first-of-type",
      ];

      for (const selector of questionSelectors) {
        const element = document.querySelector(selector);
        if (
          element &&
          element.textContent &&
          element.textContent.trim().length > 10
        ) {
          return element.textContent.trim();
        }
      }

      // Fallback: procura por qualquer texto que contenha "?"
      const allElements = document.querySelectorAll("*");
      for (const element of allElements) {
        const text = element.textContent;
        if (
          text &&
          text.includes("?") &&
          text.trim().length > 10 &&
          text.trim().length < 500
        ) {
          return text.trim();
        }
      }

      return null;
    });

    if (!currentQuestionText) {
      log(`❌ Não conseguiu capturar enunciado. Finalizando quiz.`);
      break;
    }

    const questionKey = currentQuestionText.toLowerCase().trim();
    debugLog(`📝 Enunciado: "${currentQuestionText.substring(0, 70)}..."`);

    // Verifica se já conhecemos a resposta para esta pergunta
    let knownAnswer = null;

    // Tenta encontrar exatamente
    knownAnswer = globalResponses.get(questionKey);

    // Se não encontrou exatamente, tenta por similaridade
    if (!knownAnswer) {
      for (const [storedQuestion, answer] of globalResponses.entries()) {
        if (
          storedQuestion.includes(questionKey.substring(0, 50)) ||
          questionKey.includes(storedQuestion.substring(0, 50))
        ) {
          knownAnswer = answer;
          break;
        }
      }
    }

    if (knownAnswer) {
      // Já conhecemos a resposta! Vamos responder corretamente
      debugLog(
        `✅ Resposta conhecida! Respondendo: "${knownAnswer.substring(
          0,
          70
        )}..."`
      );
      await answerWithText(page, knownAnswer);
    } else {
      // Não conhecemos a resposta. Vamos aprender.
      debugLog(`❓ Resposta desconhecida. Aprendendo...`);
      const { correctText } = await collectQuestionAnswerTexts(page);

      if (correctText) {
        // Armazena no Map global (tudo em minúsculas)
        globalResponses.set(questionKey, correctText);
        debugLog(
          `🧠 Aprendido: "${questionKey.substring(
            0,
            50
          )}..." -> "${correctText.substring(0, 50)}..."`
        );
      } else {
        debugLog(
          `❌ Não conseguiu aprender resposta. Tentando primeira alternativa.`
        );
      }
    }

    await delay(80);
    const advanced = await goNext(page);
    if (!advanced) {
      // Verifica se chegamos na tela de sucesso após o último "Next"
      const isPassed = await page.evaluate(isPassedScreen);
      if (isPassed) {
        log(
          `✅ Tela de sucesso "Passed" detectada para ${slug}! Lição completada.`
        );
        return true; // Indica que a lição foi completada com sucesso
      }
      break;
    }
    await delay(80);
  }

  // Salva as respostas aprendidas para esta lição
  correctAnswersByLesson.set(slug, new Map(globalResponses));
  log(`📊 Total de respostas no banco global: ${globalResponses.size}`);

  // Se ainda assim cair na tela de Failed, aciona Try again e refaz automaticamente
  try {
    const failed = await page.evaluate(() => {
      const bodyText = document.body ? document.body.innerText : "";
      return /\bFailed:\s*/i.test(bodyText);
    });
    if (failed) {
      log(
        `Resultado: Failed em ${slug}. Tentando "Try again" e refazendo com respostas corretas...`
      );
      const clicked = await clickTryAgain(page);
      if (clicked) {
        await page
          .waitForNavigation({ waitUntil: "domcontentloaded" })
          .catch(() => {});

        // Verifica se há página intermediária de "Start the quiz"
        const wasIntermediate = await handleIntermediateStartPage(page, slug);

        // Se não era página intermediária, aguarda as alternativas diretamente
        if (!wasIntermediate) {
          await waitForAnySelector(
            page,
            [
              SELECTORS.answersList,
              "ul li button",
              "ul li",
              '[role="list"] [role="listitem"]',
            ],
            { timeout: 15000, slug }
          );
        }

        for (let i = 0; i < learnedAnswers.length; i++) {
          const text = learnedAnswers[i];
          log(`Retry correto - Lição ${slug} | Questão ${i + 1}`);
          await answerWithText(page, text);
          await delay(60);
          const advanced = await goNext(page);
          if (!advanced) break;
          await delay(60);
        }
      }
    }
  } catch (_) {}
}

(async () => {
  const browser = await puppeteer.launch({
    headless: env("HEADLESS", "1") === "1",
    defaultViewport: { width: 1280, height: 900 },
    args: [
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--disable-dev-shm-usage",
    ],
  });
  const page = await browser.newPage();

  const correctAnswersByLesson = new Map();
  const globalResponses = new Map(); // Map global: pergunta -> resposta (tudo em minúsculas)
  // Exportação parcial em encerramento inesperado
  const dumpPartial = () => {
    try {
      const outputDir = process.cwd();
      const outputFile = env("OUTPUT_FILE", `answers-${Date.now()}.json`);
      const answersJson = Object.fromEntries(correctAnswersByLesson);
      fs.mkdirSync(outputDir, { recursive: true });
      fs.writeFileSync(
        path.join(outputDir, outputFile),
        JSON.stringify(answersJson, null, 2),
        "utf8"
      );
      log(`Dump parcial salvo em: ${path.join(outputDir, outputFile)}`);
    } catch (e) {
      console.error("Falha ao salvar dump parcial:", e.message);
    }
  };
  process.on("SIGINT", () => {
    dumpPartial();
    process.exit(130);
  });
  process.on("SIGTERM", () => {
    dumpPartial();
    process.exit(143);
  });
  process.on("uncaughtException", (err) => {
    console.error(err);
    dumpPartial();
    process.exit(1);
  });
  process.on("unhandledRejection", (err) => {
    console.error(err);
    dumpPartial();
    process.exit(1);
  });

  // Injeta cookies fornecidos pelo usuário (se houver) antes de qualquer navegação
  await applyUserCookies(page).catch(() => {});

  // Garante login antes de listar as lições
  await ensureAuthenticated(page);
  const slugs = await getLessonSlugs(page);
  log(`Encontradas ${slugs.length} lições.`);
  if (isDebugMode) {
    log(`🐛 Modo DEBUG ativado - logs detalhados habilitados`);
  }

  for (const slug of slugs) {
    log(`>>> Início da Lição: ${slug}`);
    try {
      // Tenta completar a lição até conseguir
      let success = false;
      let attempts = 0;
      const maxAttempts = 3;

      while (!success && attempts < maxAttempts) {
        attempts++;
        log(`🔄 Tentativa ${attempts}/${maxAttempts} para lição ${slug}`);

        try {
          const quizCompleted = await runQuizLearningThenPerfect(
            page,
            slug,
            correctAnswersByLesson
          );

          if (quizCompleted) {
            log(`✅ Lição ${slug} completada com sucesso!`);
            success = true;
          } else {
            // Verifica se a lição foi completada com sucesso (fallback)
            await delay(2000); // Aguarda a página carregar
            const isSuccess = await page.evaluate(() => {
              const bodyText = document.body ? document.body.innerText : "";
              return (
                /\bpassed\b/i.test(bodyText) ||
                /\bsuccess\b/i.test(bodyText) ||
                (/\bcompleted\b/i.test(bodyText) &&
                  !/\bfailed\b/i.test(bodyText))
              );
            });

            if (isSuccess) {
              log(`✅ Lição ${slug} completada com sucesso!`);
              success = true;
            } else {
              log(
                `❌ Lição ${slug} ainda não foi completada. Tentando novamente...`
              );
              if (attempts < maxAttempts) {
                await delay(3000); // Aguarda antes de tentar novamente
              }
            }
          }
        } catch (err) {
          log(`[ERRO] Lição ${slug} tentativa ${attempts}:`, err.message);
          if (attempts < maxAttempts) {
            await delay(3000); // Aguarda antes de tentar novamente
          }
        }
      }

      if (!success) {
        log(
          `❌ Lição ${slug} falhou após ${maxAttempts} tentativas. Continuando para próxima...`
        );
      } else {
        log(`✅ Lição ${slug}: concluída.`);
      }
    } catch (err) {
      console.error(`[ERRO] Lição ${slug}:`, err.message);
    }
  }

  // Resumo final
  log("Mapa de respostas corretas por lição:");
  for (const [lesson, answers] of correctAnswersByLesson.entries()) {
    console.log(lesson, "=>", answers);
  }

  // Exportar JSON com todas as respostas mapeadas
  // Sempre exportar no diretório do programa
  const outputDir = process.cwd();
  const outputFile = env("OUTPUT_FILE", `answers-${Date.now()}.json`);
  const answersJson = Object.fromEntries(correctAnswersByLesson);
  try {
    fs.mkdirSync(outputDir, { recursive: true });
    fs.writeFileSync(
      path.join(outputDir, outputFile),
      JSON.stringify(answersJson, null, 2),
      "utf8"
    );
    console.log(`\nJSON salvo em: ${path.join(outputDir, outputFile)}`);
  } catch (err) {
    console.error("Falha ao salvar JSON de respostas:", err.message);
  }

  if (env("KEEP_OPEN", "0") !== "1") {
    await browser.close();
  }
})();
