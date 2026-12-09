const Tool = require('../models/Tool');
const { decryptAuth } = require('../utils/toolSecrets');
const OpenAIService = require('./openaiService');
const ragService = require('./ragService');
const InternetSearchService = require('./internetSearchService');
const https = require('https');
const http = require('http');
const { URL } = require('url');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { v4: uuidv4 } = require('uuid');
const voiceService = require('./voiceService');
const encryptionUtil = require('../utils/encryption');
const ApiKey = require('../models/ApiKey');
const Organization = require('../models/Organization');
const KnowledgeBase = require('../models/KnowledgeBase');
const { S3Client, PutObjectCommand, GetObjectCommand } = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');

// Language-specific abbreviation dictionaries for multi-language FAQ support
const LANGUAGE_ABBREVIATIONS = {
  en: {
    // Common abbreviations
    u: 'you',
    ur: 'your',
    youre: 'you are',
    cant: 'cannot',
    wont: 'will not',
    dont: 'do not',
    isnt: 'is not',
    arent: 'are not',
    wasnt: 'was not',
    werent: 'were not',
    hasnt: 'has not',
    havent: 'have not',
    hadnt: 'had not',
    shouldnt: 'should not',
    wouldnt: 'would not',
    couldnt: 'could not',
    mustnt: 'must not',
    neednt: 'need not',
    r: 'are',
    // Common question words
    whats: 'what is',
    wheres: 'where is',
    whos: 'who is',
    hows: 'how is',
    whens: 'when is',
    whys: 'why is',
    thats: 'that is',
    theres: 'there is',
    heres: 'here is',
    // Other common abbreviations
    im: 'i am',
    ive: 'i have',
    ill: 'i will',
    id: 'i would',
    youll: 'you will',
    youd: 'you would',
    youve: 'you have',
    theyll: 'they will',
    theyd: 'they would',
    theyve: 'they have',
    were: 'we are',
    weve: 'we have',
    well: 'we will',
    wed: 'we would',
    its: 'it is',
    itll: 'it will',
    itd: 'it would',
    // Technical abbreviations
    api: 'application programming interface',
    faq: 'frequently asked questions',
    url: 'uniform resource locator',
    ui: 'user interface',
    ux: 'user experience',
    db: 'database',
    pw: 'password',
    pwd: 'password',
    pass: 'password',
    login: 'log in',
    signup: 'sign up',
    signin: 'sign in',
    logout: 'log out',
    signout: 'sign out',
  },
  es: {
    // Spanish abbreviations
    q: 'que',
    xq: 'por que',
    pq: 'por que',
    tb: 'tambien',
    tbn: 'tambien',
    tmb: 'tambien',
    x: 'por',
    xfa: 'por favor',
    pfa: 'por favor',
    qtal: 'que tal',
    cmo: 'como',
    dnd: 'donde',
    qnd: 'cuando',
    qn: 'quien',
    salu2: 'saludos',
    bss: 'besos',
    mxo: 'mucho',
    mxa: 'mucha',
    ntp: 'no te preocupes',
    sldos: 'saludos',
    tkm: 'te quiero mucho',
  },
  pt: {
    // Portuguese abbreviations
    vc: 'voce',
    vcs: 'voces',
    pq: 'por que',
    pra: 'para',
    tb: 'tambem',
    tbm: 'tambem',
    qnd: 'quando',
    qm: 'quem',
    eh: 'e',
    nd: 'nada',
    td: 'tudo',
    bjs: 'beijos',
    bjss: 'beijos',
    flw: 'falou',
    vlw: 'valeu',
    cmg: 'comigo',
    ctg: 'contigo',
    dps: 'depois',
    hj: 'hoje',
    ontem: 'ontem',
    amanha: 'amanha',
    sla: 'sei la',
    rsrs: 'risos',
    kk: 'risos',
  },
  fr: {
    // French abbreviations
    pr: 'pour',
    qd: 'quand',
    ds: 'dans',
    vs: 'vous',
    tt: 'tout',
    tte: 'toute',
    ts: 'tous',
    ttes: 'toutes',
    bcp: 'beaucoup',
    bjr: 'bonjour',
    bsr: 'bonsoir',
    slt: 'salut',
    mtn: 'maintenant',
    qqs: 'quelques',
    qqn: 'quelquun',
    qq: 'quelque',
    qc: 'quelque chose',
    pk: 'pourquoi',
    pq: 'pourquoi',
    pcq: 'parce que',
    dsl: 'desole',
    mdr: 'mort de rire',
    lol: 'mort de rire',
    cc: 'coucou',
  },
  de: {
    // German abbreviations
    u: 'und',
    od: 'oder',
    z: 'zu',
    v: 'von',
    m: 'mit',
    n: 'ein',
    ne: 'eine',
    aufm: 'auf dem',
    gehts: 'geht es',
    haste: 'hast du',
    biste: 'bist du',
    kannste: 'kannst du',
    willste: 'willst du',
    machste: 'machst du',
    isses: 'ist es',
    hats: 'hat es',
    wirds: 'wird es',
    wenns: 'wenn es',
    dass: 'dass',
    mfg: 'mit freundlichen gruessen',
    lg: 'liebe gruesse',
    vg: 'viele gruesse',
  },
  it: {
    // Italian abbreviations
    x: 'per',
    xche: 'perche',
    piu: 'piu',
    nn: 'non',
    cmq: 'comunque',
    qnd: 'quando',
    qnt: 'quanto',
    qst: 'questo',
    qlc: 'qualche',
    qlcs: 'qualcosa',
    qlcn: 'qualcuno',
    tt: 'tutto',
    tvb: 'ti voglio bene',
    tvtb: 'ti voglio tanto bene',
  },
};

class ToolService {
  constructor() {
    this.toolHandlers = new Map();
    this.internetSearchService = new InternetSearchService();
    // In-memory store for stateful presentation sessions (session_id → session data)
    this.presentationSessions = new Map();
    this.initializeSystemTools();
  }

  /**
   * Initialize built-in system tools
   */
  initializeSystemTools() {
    // Web search tool
    this.registerToolHandler('web_search', this.webSearchHandler.bind(this));

    // Webpage scraper tool
    this.registerToolHandler(
      'webpage_scraper',
      this.webpageScraperHandler.bind(this)
    );

    // Calculator tool
    this.registerToolHandler('calculator', this.calculatorHandler.bind(this));

    // LLM prompt tool (uses existing proxy system)
    this.registerToolHandler('llm_prompt', this.llmPromptHandler.bind(this));

    // Current time tool
    this.registerToolHandler(
      'current_time',
      this.currentTimeHandler.bind(this)
    );

    // JSON processor tool
    this.registerToolHandler(
      'json_processor',
      this.jsonProcessorHandler.bind(this)
    );

    // API caller tool
    this.registerToolHandler('api_caller', this.apiCallerHandler.bind(this));

    // FAQ tool
    this.registerToolHandler('faq', this.faqHandler.bind(this));

    // RAG search tool
    this.registerToolHandler('rag_search', this.ragSearchHandler.bind(this));

    // Human handoff tool
    this.registerToolHandler(
      'request_human_handoff',
      this.humanHandoffHandler.bind(this)
    );

    // Google Calendar tool
    this.registerToolHandler(
      'google_calendar',
      this.googleCalendarHandler.bind(this)
    );

    // Presentation tools
    this.registerToolHandler('create_presentation', this.createPresentationHandler.bind(this));
    this.registerToolHandler('add_slide', this.addSlideHandler.bind(this));
    this.registerToolHandler('generate_slide_audio', this.generateSlideAudioHandler.bind(this));
    this.registerToolHandler('save_presentation', this.savePresentationHandler.bind(this));
    this.registerToolHandler('set_presentation_logo', this.setPresentationLogoHandler.bind(this));
  }

  /**
   * Register a new tool handler
   */
  registerToolHandler(toolName, handler) {
    this.toolHandlers.set(toolName, handler);
  }

  /**
   * Execute a tool by name with parameters
   */
  async executeTool(toolName, parameters = {}) {
    return this.executeToolWithConfig(toolName, parameters, {});
  }

  /**
   * Execute a tool with agent-specific configuration
   */
  async executeToolWithConfig(toolName, parameters = {}, agentToolConfig = {}) {
    const startTime = Date.now();

    try {
      console.log(`Executing tool '${toolName}' with parameters:`, parameters);
      console.log('Agent tool config:', agentToolConfig);

      // Get tool handler
      const handler = this.toolHandlers.get(toolName);
      if (!handler) {
        throw new Error(`No handler registered for tool '${toolName}'`);
      }

      // For built-in tools, use agent config directly
      // Try to get tool definition from database for validation/logging, but don't fail if DB is unavailable
      let tool = null;
      let baseConfig = {};

      try {
        tool = await Tool.findOne({ name: toolName, is_active: true });
        if (tool) {
          // Validate parameters if tool exists in DB
          tool.validateParameters(parameters);
          baseConfig = tool.implementation.config || {};
        }
      } catch (dbError) {
        // If database is unavailable, continue with built-in tools
        console.log(
          `Database unavailable for tool '${toolName}', using built-in configuration`
        );
      }

      // Merge tool config with agent-specific config
      const mergedConfig = {
        ...baseConfig,
        ...agentToolConfig,
      };

      // Execute tool
      const result = await handler(parameters, mergedConfig);
      const executionTime = Date.now() - startTime;

      // Summarize API results if enabled and result is large
      let finalResult = result;
      if (
        toolName === 'api_caller' &&
        result &&
        mergedConfig.summarization?.enabled
      ) {
        finalResult = await this.maybeSummarizeApiResult(
          result,
          parameters,
          mergedConfig.summarization,
          mergedConfig._agent_api_key
        );
      }

      // Record usage stats (only if tool exists in DB)
      if (tool) {
        try {
          await tool.recordUsage(true, executionTime);
        } catch (recordError) {
          console.log(
            `Failed to record usage for '${toolName}':`,
            recordError.message
          );
        }
      }

      return {
        success: true,
        result: finalResult,
        execution_time_ms: executionTime,
        tool_name: toolName,
      };
    } catch (error) {
      const executionTime = Date.now() - startTime;
      console.error(`Tool '${toolName}' execution failed:`, error.message);

      // Try to record failed usage
      try {
        const tool = await Tool.findOne({ name: toolName });
        if (tool) {
          await tool.recordUsage(false, executionTime);
        }
      } catch (recordError) {
        // Ignore recording errors
      }

      return {
        success: false,
        error: error.message,
        execution_time_ms: executionTime,
        tool_name: toolName,
      };
    }
  }

  /**
   * Get available tools for an agent
   */
  async getAvailableTools(toolNames = []) {
    if (toolNames.length === 0) {
      return await Tool.find({ is_active: true }).select(
        'name display_name description parameters_schema'
      );
    }

    return await Tool.find({
      name: { $in: toolNames },
      is_active: true,
    }).select('name display_name description parameters_schema');
  }

  // ===== BUILT-IN TOOL HANDLERS =====

  /**
   * Web search tool handler
   */
  async webSearchHandler(parameters, config) {
    const { query, max_results = 5, provider = 'brave' } = parameters;

    if (!query) {
      throw new Error('Query parameter is required for web search');
    }

    // Get encrypted API key from agent tool config
    let searchApiKey = null;
    if (config.encrypted_api_key) {
      try {
        const encryptionUtil = require('../utils/encryption');
        searchApiKey = encryptionUtil.decrypt(config.encrypted_api_key);
      } catch (error) {
        console.warn('Failed to decrypt search API key:', error.message);
      }
    }

    // If no API key found, fall back to placeholder implementation
    if (!searchApiKey) {
      console.log(
        'No search API key configured, using placeholder implementation'
      );
      return {
        query,
        provider: 'placeholder',
        results: [
          {
            title: 'Example Search Result',
            url: 'https://example.com',
            snippet: `This is a placeholder search result for query: ${query}. Configure a search API key to enable real search.`,
          },
        ],
        total_results: 1,
        search_time_ms: 100,
      };
    }

    try {
      // Use provider from config first, then from parameters
      const searchProvider = config.provider || provider;
      const maxResults = config.default_max_results || max_results;

      // Use the internet search service with the configured provider
      const searchOptions = {
        provider: searchProvider,
        max_results: maxResults,
        api_key: searchApiKey,
      };

      return await this.internetSearchService.search(query, searchOptions);
    } catch (error) {
      console.error('Internet search failed:', error.message);

      // Return error information but don't fail completely
      return {
        query,
        provider: config.search_provider || provider,
        results: [],
        total_results: 0,
        search_time_ms: 0,
        error: error.message,
      };
    }
  }

  /**
   * Webpage scraper tool handler
   */
  async webpageScraperHandler(parameters, config) {
    const { url, provider = 'local' } = parameters;

    if (!url) {
      throw new Error('URL parameter is required for webpage scraper');
    }

    const startTime = Date.now();

    // Get encrypted API key from agent tool config
    let scraperApiKey = null;
    if (config.encrypted_api_key) {
      try {
        const encryptionUtil = require('../utils/encryption');
        scraperApiKey = encryptionUtil.decrypt(config.encrypted_api_key);
      } catch (error) {
        console.warn('Failed to decrypt scraper API key:', error.message);
      }
    }

    try {
      const scrapeProvider = config.provider || provider;

      if (scrapeProvider === 'local') {
        return await this.localWebpageScraper(url, startTime);
      } else if (scrapeProvider === 'tavily') {
        if (!scraperApiKey) {
          // Fall back to local scraper if no API key is configured
          console.log(
            'No Tavily API key configured, falling back to local scraper'
          );
          return await this.localWebpageScraper(url, startTime);
        }
        return await this.tavilyWebpageScraper(url, scraperApiKey, startTime);
      } else {
        throw new Error(`Unsupported scraper provider: ${scrapeProvider}`);
      }
    } catch (error) {
      console.error('Webpage scraper error:', error);
      return {
        url,
        provider: config.provider || provider,
        content: '',
        title: '',
        success: false,
        error: error.message,
        scrape_time_ms: Date.now() - startTime,
      };
    }
  }

  /**
   * Local webpage scraper implementation
   */
  async localWebpageScraper(url, startTime) {
    return new Promise((resolve, reject) => {
      const https = require('https');
      const http = require('http');
      const { URL } = require('url');

      try {
        const parsedUrl = new URL(url);
        const protocol = parsedUrl.protocol === 'https:' ? https : http;

        const options = {
          method: 'GET',
          timeout: 10000,
          headers: {
            'User-Agent': 'Mozilla/5.0 (compatible; LLM-Crafter-Scraper/1.0)',
          },
        };

        const req = protocol.request(parsedUrl, options, res => {
          let data = '';

          res.on('data', chunk => {
            data += chunk;
          });

          res.on('end', () => {
            try {
              // Extract text content from HTML
              const textContent = this.extractTextFromHtml(data);
              const title = this.extractTitleFromHtml(data);

              resolve({
                url,
                provider: 'local',
                content: textContent,
                title: title,
                success: true,
                scrape_time_ms: Date.now() - startTime,
              });
            } catch (error) {
              reject(new Error(`Failed to parse HTML: ${error.message}`));
            }
          });
        });

        req.on('error', error => {
          reject(new Error(`Request failed: ${error.message}`));
        });

        req.on('timeout', () => {
          req.destroy();
          reject(new Error('Request timeout'));
        });

        req.end();
      } catch (error) {
        reject(new Error(`Invalid URL: ${error.message}`));
      }
    });
  }

  /**
   * Tavily webpage scraper implementation using extract API
   */
  async tavilyWebpageScraper(url, apiKey, startTime) {
    return new Promise((resolve, reject) => {
      const https = require('https');

      const postData = JSON.stringify({
        urls: [url],
      });

      const options = {
        hostname: 'api.tavily.com',
        path: '/extract',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
          'Content-Length': Buffer.byteLength(postData),
        },
        timeout: 30000,
      };

      const req = https.request(options, res => {
        let data = '';

        res.on('data', chunk => {
          data += chunk;
        });

        res.on('end', () => {
          try {
            const result = JSON.parse(data);

            if (
              res.statusCode === 200 &&
              result.results &&
              result.results.length > 0
            ) {
              const extractedContent = result.results[0];
              resolve({
                url,
                provider: 'tavily',
                content:
                  extractedContent.raw_content ||
                  extractedContent.content ||
                  '',
                title: extractedContent.title || '',
                success: true,
                scrape_time_ms: Date.now() - startTime,
              });
            } else {
              reject(
                new Error(
                  result.error || `HTTP ${res.statusCode}: ${res.statusMessage}`
                )
              );
            }
          } catch (error) {
            reject(
              new Error(`Failed to parse Tavily response: ${error.message}`)
            );
          }
        });
      });

      req.on('error', error => {
        reject(new Error(`Tavily request failed: ${error.message}`));
      });

      req.on('timeout', () => {
        req.destroy();
        reject(new Error('Tavily request timeout'));
      });

      req.write(postData);
      req.end();
    });
  }

  /**
   * Extract text content from HTML
   */
  extractTextFromHtml(html) {
    // Simple HTML to text conversion - remove all HTML tags
    return html
      .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '') // Remove script tags and content
      .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '') // Remove style tags and content
      .replace(/<[^>]*>/g, '') // Remove all HTML tags
      .replace(/\s+/g, ' ') // Replace multiple whitespace with single space
      .trim();
  }

  /**
   * Extract title from HTML
   */
  extractTitleFromHtml(html) {
    const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    return titleMatch ? titleMatch[1].trim() : '';
  }

  /**
   * Calculator tool handler
   */
  async calculatorHandler(parameters, config) {
    const { expression } = parameters;

    if (!expression) {
      throw new Error('Expression parameter is required for calculator');
    }

    try {
      // Simple safe evaluation (you might want to use a more robust math parser)
      // This is a basic implementation - consider using libraries like math.js for production
      const result = this.evaluateExpression(expression);

      return {
        expression,
        result,
        type: typeof result,
      };
    } catch (error) {
      throw new Error(`Calculator error: ${error.message}`);
    }
  }

  /**
   * LLM prompt tool handler - integrates with existing proxy system
   */
  async llmPromptHandler(parameters, config) {
    const {
      prompt,
      system_prompt = null,
      model = 'gpt-4o-mini',
      temperature = 0.7,
      max_tokens = 1000,
      api_key_id,
    } = parameters;

    if (!prompt) {
      throw new Error('Prompt parameter is required');
    }

    if (!api_key_id) {
      throw new Error('API key ID is required for LLM prompt tool');
    }

    // Use the existing OpenAI service
    const APIKey = require('../models/ApiKey');
    const apiKey = await APIKey.findById(api_key_id).populate('provider');

    if (!apiKey || !apiKey.is_active) {
      throw new Error('Invalid or inactive API key');
    }

    // Get decrypted API key
    let decryptedKey;
    try {
      decryptedKey = apiKey.getDecryptedKey();
    } catch (error) {
      throw new Error(`Failed to decrypt API key: ${error.message}`);
    }

    const openai = new OpenAIService(decryptedKey, apiKey.provider.name);
    const result = await openai.generateCompletion(
      model,
      prompt,
      { temperature, max_tokens },
      system_prompt
    );

    return {
      prompt,
      response: result.content,
      model,
      usage: result.usage,
      finish_reason: result.finish_reason,
    };
  }

  /**
   * Current time tool handler
   */
  async currentTimeHandler(parameters, config) {
    const { format = 'iso' } = parameters;
    let { timezone = 'UTC' } = parameters;

    // Fall back to UTC on an invalid timezone instead of throwing
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: timezone });
    } catch {
      timezone = 'UTC';
    }

    const now = new Date();

    let formattedTime;
    if (format === 'iso') {
      formattedTime = now.toISOString();
    } else if (format === 'unix') {
      formattedTime = Math.floor(now.getTime() / 1000);
    } else if (format === 'human') {
      formattedTime = now.toLocaleString('en-US', {
        timeZone: timezone,
        weekday: 'long',
        year: 'numeric',
        month: 'long',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      });
    } else {
      formattedTime = now.toString();
    }

    // Date components in the requested timezone (not UTC), so "today" is
    // correct for the user near midnight
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat('en-US', {
        timeZone: timezone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
        weekday: 'long',
      })
        .formatToParts(now)
        .map(p => [p.type, p.value])
    );
    const year = parseInt(parts.year);
    const month = parseInt(parts.month);
    const day = parseInt(parts.day);
    const dateString = `${parts.year}-${parts.month}-${parts.day}`;
    const localTime = `${parts.hour}:${parts.minute}`;
    const dayOfWeek = parts.weekday;

    // Pre-computed calendar for the next two weeks, so the model never has
    // to do weekday arithmetic itself ("tomorrow", "next Monday", ...).
    // Uses pure calendar math at UTC noon to avoid DST edge cases.
    const WEEKDAYS = [
      'Sunday',
      'Monday',
      'Tuesday',
      'Wednesday',
      'Thursday',
      'Friday',
      'Saturday',
    ];
    const upcomingDays = [];
    for (let i = 0; i < 14; i++) {
      const d = new Date(Date.UTC(year, month - 1, day + i, 12));
      const entry = {
        date: d.toISOString().slice(0, 10),
        day_of_week: WEEKDAYS[d.getUTCDay()],
      };
      if (i === 0) entry.relative = 'today';
      else if (i === 1) entry.relative = 'tomorrow';
      else if (i < 8) entry.relative = `this coming ${entry.day_of_week}`;
      else entry.relative = `${entry.day_of_week} of the following week`;
      upcomingDays.push(entry);
    }

    const result = {
      success: true,
      current_date: dateString, // Easy to parse: "2025-10-28"
      day_of_week: dayOfWeek,
      local_time: localTime,
      current_time: formattedTime,
      timestamp: formattedTime,
      timezone,
      format,
      unix_timestamp: Math.floor(now.getTime() / 1000),
      iso_string: now.toISOString(),
      year,
      month,
      day,
      upcoming_days: upcomingDays,
      message: `Today is ${dayOfWeek}, ${dateString}, ${localTime} (${timezone}). Use upcoming_days to resolve relative dates like "tomorrow" or "next Monday" instead of calculating them.`,
    };

    return result;
  }

  /**
   * JSON processor tool handler
   */
  async jsonProcessorHandler(parameters, config) {
    const { data, operation = 'parse', path = null } = parameters;

    try {
      let result;

      switch (operation) {
        case 'parse':
          result = typeof data === 'string' ? JSON.parse(data) : data;
          break;

        case 'stringify':
          result = JSON.stringify(data, null, 2);
          break;

        case 'extract':
          if (!path) {
            throw new Error('Path parameter required for extract operation');
          }
          result = this.extractFromPath(data, path);
          break;

        case 'validate':
          result = {
            valid: true,
            type: Array.isArray(data) ? 'array' : typeof data,
            keys: typeof data === 'object' ? Object.keys(data) : null,
          };
          break;

        default:
          throw new Error(`Unsupported operation: ${operation}`);
      }

      return {
        operation,
        result,
        success: true,
      };
    } catch (error) {
      throw new Error(`JSON processing error: ${error.message}`);
    }
  }

  /**
   * API caller tool handler
   */
  async apiCallerHandler(parameters, config) {
    const {
      endpoint_name,
      method = 'GET',
      headers = {},
      query_params = {},
      path_params = {},
      body_data = null,
      timeout = 30000,
    } = parameters;

    // Check if we have endpoint_name (new format) or url (legacy format)
    if (!endpoint_name && !parameters.url) {
      throw new Error(
        'Either endpoint_name or url parameter is required for API caller'
      );
    }

    let finalUrl;
    const authHeaders = {};
    // TLS certificates are always verified. The only exception is an explicit,
    // per-endpoint (or per-tool) `allow_insecure_tls: true`, e.g. for an internal
    // service with a self-signed certificate. See docs/security.
    let allowInsecureTls = config.allow_insecure_tls === true;

    if (endpoint_name) {
      // New endpoint-based format
      if (!config.endpoints || !config.endpoints[endpoint_name]) {
        throw new Error(
          `Endpoint '${endpoint_name}' not configured for this agent`
        );
      }

      const endpointConfig = config.endpoints[endpoint_name];
      if (endpointConfig.allow_insecure_tls === true) allowInsecureTls = true;

      if (!endpointConfig.base_url || !endpointConfig.path) {
        throw new Error(
          `Endpoint '${endpoint_name}' missing base_url or path configuration`
        );
      }

      // Build URL from endpoint configuration
      let path = endpointConfig.path;

      // Replace path parameters
      for (const [key, value] of Object.entries(path_params)) {
        path = path.replace(`{${key}}`, encodeURIComponent(value));
      }

      // Build base URL
      finalUrl = new URL(path, endpointConfig.base_url);

      // Add query parameters
      for (const [key, value] of Object.entries(query_params)) {
        finalUrl.searchParams.append(key, value);
      }

      // Handle authentication - prioritize endpoint-level auth over global auth.
      // Secrets are stored encrypted (utils/toolSecrets.js) and decrypted only here.
      const authConfig = decryptAuth(endpointConfig.authentication || config.authentication);

      if (authConfig) {
        switch (authConfig.type) {
          case 'bearer_token':
            if (authConfig.token) {
              authHeaders['Authorization'] = `Bearer ${authConfig.token}`;
            }
            break;
          case 'api_key':
            if (authConfig.key_value) {
              // New endpoint-level format
              if (authConfig.location === 'header') {
                authHeaders[authConfig.key_name] = authConfig.key_value;
              } else if (authConfig.location === 'query') {
                finalUrl.searchParams.append(
                  authConfig.key_name,
                  authConfig.key_value
                );
              }
            } else if (authConfig.api_key) {
              // Legacy global format
              if (authConfig.header) {
                authHeaders[authConfig.header] = authConfig.api_key;
              } else {
                // Default to X-API-Key if no header specified
                authHeaders['X-API-Key'] = authConfig.api_key;
              }
            }
            break;
          case 'cookie':
            if (authConfig.cookie) {
              authHeaders['Cookie'] = authConfig.cookie;
            }
            break;
        }
      }
    } else {
      // Legacy URL format (for backward compatibility)
      finalUrl = new URL(parameters.url);
    }

    try {
      const isHttps = finalUrl.protocol === 'https:';
      const httpModule = isHttps ? https : http;

      // Merge all headers
      const finalHeaders = {
        'Content-Type': 'application/json',
        ...authHeaders,
        ...(config.conversation_id ? { 'X-Conversation-ID': config.conversation_id } : {}),
        ...headers,
      };

      // Prepare request options
      const options = {
        hostname: finalUrl.hostname,
        port: finalUrl.port || (isHttps ? 443 : 80),
        path: finalUrl.pathname + finalUrl.search,
        method: method.toUpperCase(),
        headers: finalHeaders,
        timeout,
        rejectUnauthorized: !allowInsecureTls,
      };
      if (allowInsecureTls && isHttps) {
        console.warn(`[api_caller] TLS verification disabled for ${finalUrl.hostname} (allow_insecure_tls)`);
      }

      // Add body if present
      let requestBody = null;
      if (
        body_data &&
        (method.toUpperCase() === 'POST' ||
          method.toUpperCase() === 'PUT' ||
          method.toUpperCase() === 'PATCH')
      ) {
        requestBody =
          typeof body_data === 'string' ? body_data : JSON.stringify(body_data);
        options.headers['Content-Length'] = Buffer.byteLength(requestBody);
      }

      return new Promise((resolve, reject) => {
        const req = httpModule.request(options, res => {
          let data = '';
          res.on('data', chunk => {
            data += chunk;
          });

          res.on('end', () => {
            try {
              const result = {
                endpoint_name,
                url: finalUrl.toString(),
                method: method.toUpperCase(),
                status_code: res.statusCode,
                headers: res.headers,
                success: res.statusCode >= 200 && res.statusCode < 300,
              };

              // Try to parse JSON response
              try {
                result.body = JSON.parse(data);
              } catch (parseError) {
                // Not JSON, keep as string
                result.body = data;
              }

              // Add raw data field for compatibility
              result.data = data;

              resolve(result);
            } catch (error) {
              reject(new Error(`Response processing error: ${error.message}`));
            }
          });
        });

        req.on('timeout', () => {
          req.destroy();
          reject(new Error('Request timeout'));
        });

        req.on('error', error => {
          reject(new Error(`Request error: ${error.message}`));
        });

        // Send request body if present
        if (requestBody) {
          req.write(requestBody);
        }

        req.end();
      });
    } catch (error) {
      throw new Error(`API call failed: ${error.message}`);
    }
  }

  /**
   * FAQ tool handler using semantic similarity with OpenAI embeddings
   */
  async faqHandler(parameters, config) {
    console.log('FAQ Handler called with parameters:', parameters);
    console.log('FAQ Handler config:', config);

    const { question, language = 'auto' } = parameters;
    const startTime = Date.now();

    if (!question) {
      throw new Error('Question parameter is required for FAQ search');
    }

    // Get FAQ data from config
    const faqs = config.faqs || [];
    if (faqs.length === 0) {
      return {
        question,
        matched_faq: null,
        success: false,
        error: 'No FAQ data configured',
        execution_time_ms: Date.now() - startTime,
      };
    }

    console.log(`FAQ handler processing question: "${question}"`);
    console.log(`Available FAQs: ${faqs.length}`);

    try {
      // Use hybrid matching system for better accuracy
      const result = await this.calculateHybridFAQMatching(
        question,
        faqs,
        config,
        language
      );

      console.log('FAQ matching result:', result);
      return result;
    } catch (error) {
      console.error('FAQ handler error:', error);

      // Fallback to enhanced text matching if semantic matching fails
      console.log('Attempting fallback to enhanced text matching...');

      const detectedLanguage =
        language === 'auto' ? this.detectLanguage(question) : language;
      const threshold = config.threshold || 0.3;

      const matches = faqs.map(faq => {
        const confidence = this.calculateEnhancedTextSimilarity(
          question,
          faq.question,
          detectedLanguage
        );
        return {
          question: faq.question,
          answer: faq.answer,
          category: faq.category || 'general',
          confidence,
          method: 'enhanced_text',
        };
      });

      matches.sort((a, b) => b.confidence - a.confidence);
      const validMatches = this.filterRelevantMatches(matches, threshold);
      const bestMatch = validMatches.length > 0 ? validMatches[0] : null;

      return {
        question,
        detected_language: detectedLanguage,
        matched_faq: bestMatch,
        all_matches: validMatches.slice(0, 5),
        success: bestMatch !== null,
        execution_time_ms: Date.now() - startTime,
        fallback_used: true,
        matching_method: 'enhanced_text',
      };
    }
  }

  /**
   * Hybrid FAQ matching system combining multiple approaches for better accuracy
   */
  async calculateHybridFAQMatching(question, faqs, config, language = 'en') {
    const startTime = Date.now();
    const detectedLanguage =
      language === 'auto' ? this.detectLanguage(question) : language;
    const threshold = config.threshold || 0.3;

    console.log(
      `Hybrid FAQ matching - Language: ${detectedLanguage}, Threshold: ${threshold}`
    );

    try {
      // First try semantic similarity if API key is available
      if (config._agent_api_key) {
        console.log('Attempting semantic similarity matching...');
        const semanticResult = await this.calculateSemanticSimilarity(
          question,
          faqs,
          config
        );

        if (
          semanticResult &&
          semanticResult.matches &&
          semanticResult.matches.length > 0
        ) {
          console.log(
            `Semantic similarity found ${semanticResult.matches.length} matches`
          );

          // Filter matches by threshold and relevance
          const validMatches = this.filterRelevantMatches(
            semanticResult.matches,
            threshold
          );
          console.log(`After filtering: ${validMatches.length} valid matches`);

          if (validMatches.length > 0) {
            return {
              question,
              detected_language: detectedLanguage,
              matched_faq: validMatches[0],
              all_matches: validMatches.slice(0, 5),
              success: true,
              execution_time_ms: Date.now() - startTime,
              matching_method: 'semantic',
              debug: {
                total_matches: semanticResult.matches.length,
                matches_after_filtering: validMatches.length,
                threshold_used: threshold,
              },
            };
          }
        }
      }

      // Fallback to enhanced text similarity
      console.log('Falling back to enhanced text similarity...');
      const matches = faqs.map(faq => {
        const confidence = this.calculateEnhancedTextSimilarity(
          question,
          faq.question,
          detectedLanguage
        );
        return {
          question: faq.question,
          answer: faq.answer,
          category: faq.category || 'general',
          confidence,
          method: 'enhanced_text',
        };
      });

      matches.sort((a, b) => b.confidence - a.confidence);
      const validMatches = this.filterRelevantMatches(matches, threshold);
      const bestMatch = validMatches.length > 0 ? validMatches[0] : null;

      return {
        question,
        detected_language: detectedLanguage,
        matched_faq: bestMatch,
        all_matches: validMatches.slice(0, 5),
        success: bestMatch !== null,
        execution_time_ms: Date.now() - startTime,
        fallback_used: true,
        matching_method: 'enhanced_text',
        debug: {
          total_matches: matches.length,
          matches_after_filtering: validMatches.length,
          threshold_used: threshold,
        },
      };
    } catch (error) {
      console.error(
        'FAQ hybrid matching failed, falling back to basic similarity:',
        error.message
      );

      // Final fallback to basic text similarity
      const matches = faqs.map(faq => {
        const confidence = this.calculateBasicTextSimilarity(
          question,
          faq.question
        );
        return {
          question: faq.question,
          answer: faq.answer,
          category: faq.category || 'general',
          confidence,
          method: 'basic_text',
        };
      });

      matches.sort((a, b) => b.confidence - a.confidence);
      const validMatches = this.filterRelevantMatches(matches, threshold);
      const bestMatch = validMatches.length > 0 ? validMatches[0] : null;

      return {
        question,
        detected_language: detectedLanguage,
        matched_faq: bestMatch,
        all_matches: validMatches.slice(0, 5),
        success: bestMatch !== null,
        execution_time_ms: Date.now() - startTime,
        fallback_used: true,
        matching_method: 'basic_text',
        error: error.message,
      };
    }
  }

  /**
   * Calculate semantic similarity using OpenAI embeddings
   */
  async calculateSemanticSimilarity(question, faqs, config) {
    console.log('Starting semantic similarity calculation...');
    console.log(`Question: "${question}"`);
    console.log(`Question length: ${question.length}`);

    if (!config._agent_api_key) {
      console.log('No agent API key available for semantic similarity');
      return null;
    }

    try {
      // Create OpenAI service instance with agent's API key
      console.log('Creating OpenAI service instance...');
      let openaiService;

      if (
        typeof config._agent_api_key === 'object' &&
        config._agent_api_key.getDecryptedKey
      ) {
        // It's an API key object, decrypt it
        const decryptedKey = config._agent_api_key.getDecryptedKey();
        console.log(
          `Decrypted API key length: ${decryptedKey ? decryptedKey.length : 'null'}`
        );
        openaiService = new OpenAIService(decryptedKey);
      } else if (typeof config._agent_api_key === 'string') {
        // It's already a string
        console.log(
          `API key is string, length: ${config._agent_api_key.length}`
        );
        openaiService = new OpenAIService(config._agent_api_key);
      } else {
        console.error('Invalid API key format:', typeof config._agent_api_key);
        return null;
      }

      // Get embedding for the question
      console.log('Getting embedding for question...');
      const questionEmbedding = await this.getTextEmbedding(
        question,
        openaiService
      );
      if (!questionEmbedding) {
        console.error('Failed to get question embedding');
        return null;
      }

      console.log(`Question embedding dimensions: ${questionEmbedding.length}`);

      // Get embeddings for all FAQ questions and calculate similarities
      console.log(`Getting embeddings for ${faqs.length} FAQ entries...`);
      const matches = await Promise.all(
        faqs.map(async (faq, index) => {
          try {
            console.log(`Processing FAQ ${index + 1}: "${faq.question}"`);
            const faqEmbedding = await this.getTextEmbedding(
              faq.question,
              openaiService
            );
            if (!faqEmbedding) {
              console.log(`Failed to get embedding for FAQ: "${faq.question}"`);
              return null;
            }

            const similarity = this.cosineSimilarity(
              questionEmbedding,
              faqEmbedding
            );
            console.log(
              `Similarity for "${faq.question}": ${similarity.toFixed(3)}`
            );

            return {
              question: faq.question,
              answer: faq.answer,
              category: faq.category || 'general',
              confidence: similarity,
              method: 'semantic',
            };
          } catch (error) {
            console.error(
              `Error processing FAQ "${faq.question}":`,
              error.message
            );
            return null;
          }
        })
      );

      // Filter out null results and sort by confidence
      const validMatches = matches.filter(match => match !== null);
      validMatches.sort((a, b) => b.confidence - a.confidence);

      console.log(
        `Semantic similarity complete. Found ${validMatches.length} valid matches out of ${faqs.length} FAQs`
      );
      return { matches: validMatches };
    } catch (error) {
      console.error('Semantic similarity calculation failed:', error.message);
      console.error('Error stack:', error.stack);
      return null;
    }
  }

  /**
   * Get text embedding using OpenAI
   */
  async getTextEmbedding(text, openaiService) {
    try {
      // Validate and clean the input text
      if (!text || typeof text !== 'string') {
        console.error('Invalid text input for embedding:', text);
        return null;
      }

      const cleanText = text.trim();
      if (cleanText.length === 0) {
        console.error('Empty text after cleaning:', text);
        return null;
      }

      console.log(
        `Getting embedding for text: "${cleanText}" (length: ${cleanText.length})`
      );

      // Call the OpenAI service with proper parameter format
      const response = await openaiService.createEmbedding({
        input: cleanText,
        model: 'text-embedding-3-small',
      });

      if (
        !response ||
        !response.data ||
        !response.data[0] ||
        !response.data[0].embedding
      ) {
        console.error('Invalid embedding response structure:', response);
        return null;
      }

      console.log(
        `Successfully got embedding with ${response.data[0].embedding.length} dimensions`
      );
      return response.data[0].embedding;
    } catch (error) {
      console.error('Failed to get text embedding:', error.message);
      return null;
    }
  }

  /**
   * Filter matches based on relevance and threshold
   */
  filterRelevantMatches(matches, threshold = 0.5) {
    console.log(`Filtering matches with threshold: ${threshold}`);
    console.log(`Input matches: ${matches.length}`);

    if (matches.length === 0) {
      console.log('No matches to filter');
      return [];
    }

    // Sort by confidence
    matches.sort((a, b) => b.confidence - a.confidence);

    // Log all match scores for debugging
    matches.forEach((match, index) => {
      console.log(
        `Match ${index + 1}: confidence=${match.confidence.toFixed(3)}, question="${match.question}"`
      );
    });

    // Apply threshold filter
    const thresholdFiltered = matches.filter(
      match => match.confidence >= threshold
    );
    console.log(
      `After threshold filter (>= ${threshold}): ${thresholdFiltered.length} matches`
    );

    if (thresholdFiltered.length === 0) {
      console.log('No matches met the threshold requirement');
      return [];
    }

    // Apply relevance filter - ensure the best match is significantly better than noise
    const bestScore = thresholdFiltered[0].confidence;

    // Dynamic minimum relevant score based on match method
    let minRelevantScore;
    if (thresholdFiltered[0].method === 'semantic') {
      // For semantic matching, use a higher relative threshold
      minRelevantScore = Math.max(threshold, bestScore * 0.8);
    } else {
      // For text matching, be more lenient but still filter noise
      minRelevantScore = Math.max(threshold, bestScore * 0.7);
    }

    // Additional quality check: if the best score is very low, increase the relative threshold
    if (bestScore < 0.5) {
      minRelevantScore = Math.max(minRelevantScore, bestScore * 0.85);
    }

    const relevantMatches = thresholdFiltered.filter(
      match => match.confidence >= minRelevantScore
    );
    console.log(
      `After relevance filter (>= ${minRelevantScore.toFixed(3)}): ${relevantMatches.length} matches`
    );

    // Final sanity check: if we have multiple matches with very similar scores,
    // only keep the top ones to avoid confusion
    if (relevantMatches.length > 3) {
      const scoreGap =
        relevantMatches[0].confidence - relevantMatches[2].confidence;
      if (scoreGap < 0.1) {
        // Scores are too close, only keep top 3
        console.log('Scores too close, limiting to top 3 matches');
        return relevantMatches.slice(0, 3);
      }
    }

    return relevantMatches;
  }

  /**
   * Calculate enhanced text similarity with multi-language support
   */
  calculateEnhancedTextSimilarity(text1, text2, language = 'en') {
    // Normalize and expand abbreviations
    const normalized1 = this.normalizeText(text1, language);
    const normalized2 = this.normalizeText(text2, language);

    // Check for exact word matches that indicate opposite meanings
    const negationPenalty = this.calculateNegationPenalty(
      normalized1,
      normalized2
    );

    // Calculate multiple similarity metrics
    const jaccardScore = this.jaccardSimilarity(normalized1, normalized2);
    const levenshteinScore = this.normalizedLevenshtein(
      normalized1,
      normalized2
    );
    const wordOverlapScore = this.wordOverlapSimilarity(
      normalized1,
      normalized2
    );
    const ngramScore = this.ngramSimilarity(normalized1, normalized2, 2);

    // Semantic context bonus for related concepts
    const contextBonus = this.calculateContextBonus(normalized1, normalized2);

    // Weighted combination of metrics
    const weights = {
      jaccard: 0.3,
      levenshtein: 0.2,
      wordOverlap: 0.3,
      ngram: 0.2,
    };

    const combinedScore =
      jaccardScore * weights.jaccard +
      levenshteinScore * weights.levenshtein +
      wordOverlapScore * weights.wordOverlap +
      ngramScore * weights.ngram;

    // Apply negation penalty and context bonus
    const finalScore =
      Math.max(0, combinedScore - negationPenalty) + contextBonus;

    return Math.min(1, Math.max(0, finalScore));
  }

  /**
   * Calculate basic text similarity
   */
  calculateBasicTextSimilarity(text1, text2) {
    const normalized1 = text1.toLowerCase().trim();
    const normalized2 = text2.toLowerCase().trim();

    if (normalized1 === normalized2) {
      return 1.0;
    }

    return this.jaccardSimilarity(normalized1, normalized2);
  }

  /**
   * Normalize text for better matching
   */
  normalizeText(text, language = 'en') {
    let normalized = text.toLowerCase().trim();

    // Remove extra whitespace
    normalized = normalized.replace(/\s+/g, ' ');

    // Remove punctuation but keep apostrophes for contractions
    normalized = normalized.replace(/[^\w\s']/g, '');

    // Expand abbreviations based on language
    normalized = this.expandAbbreviations(normalized, language);

    return normalized;
  }

  /**
   * Expand abbreviations based on language
   */
  expandAbbreviations(text, language = 'en') {
    const abbreviations =
      LANGUAGE_ABBREVIATIONS[language] || LANGUAGE_ABBREVIATIONS.en;
    const words = text.split(/\s+/);

    const expanded = words.map(word => {
      const cleanWord = word.replace(/[^\w]/g, '');
      return abbreviations[cleanWord] || word;
    });

    return expanded.join(' ');
  }

  /**
   * Detect language of text (simple heuristic)
   */
  detectLanguage(text) {
    const normalized = text.toLowerCase();

    // Simple language detection based on common words
    const languagePatterns = {
      es: /\b(que|como|donde|cuando|por|para|con|una|este|esta|muy|mas|todo|hacer|tiempo|año|si|no|hola|gracias)\b/g,
      pt: /\b(que|como|onde|quando|por|para|com|uma|este|esta|muito|mais|todo|fazer|tempo|ano|sim|nao|ola|obrigado)\b/g,
      fr: /\b(que|comment|ou|quand|pour|avec|une|cette|tres|plus|tout|faire|temps|annee|oui|non|bonjour|merci)\b/g,
      de: /\b(was|wie|wo|wann|fur|mit|eine|diese|sehr|mehr|alle|machen|zeit|jahr|ja|nein|hallo|danke)\b/g,
      it: /\b(che|come|dove|quando|per|con|una|questa|molto|piu|tutto|fare|tempo|anno|si|no|ciao|grazie)\b/g,
    };

    let maxMatches = 0;
    let detectedLang = 'en';

    for (const [lang, pattern] of Object.entries(languagePatterns)) {
      const matches = (normalized.match(pattern) || []).length;
      if (matches > maxMatches) {
        maxMatches = matches;
        detectedLang = lang;
      }
    }

    return detectedLang;
  }

  /**
   * Calculate Jaccard similarity
   */
  jaccardSimilarity(text1, text2) {
    const set1 = new Set(text1.split(/\s+/));
    const set2 = new Set(text2.split(/\s+/));

    const intersection = new Set([...set1].filter(x => set2.has(x)));
    const union = new Set([...set1, ...set2]);

    return intersection.size / union.size;
  }

  /**
   * Calculate normalized Levenshtein distance
   */
  normalizedLevenshtein(text1, text2) {
    const distance = this.levenshteinDistance(text1, text2);
    const maxLength = Math.max(text1.length, text2.length);
    return maxLength > 0 ? 1 - distance / maxLength : 1;
  }

  /**
   * Calculate Levenshtein distance
   */
  levenshteinDistance(str1, str2) {
    const matrix = Array(str2.length + 1)
      .fill(null)
      .map(() => Array(str1.length + 1).fill(null));

    for (let i = 0; i <= str1.length; i++) {
      matrix[0][i] = i;
    }

    for (let j = 0; j <= str2.length; j++) {
      matrix[j][0] = j;
    }

    for (let j = 1; j <= str2.length; j++) {
      for (let i = 1; i <= str1.length; i++) {
        const indicator = str1[i - 1] === str2[j - 1] ? 0 : 1;
        matrix[j][i] = Math.min(
          matrix[j][i - 1] + 1,
          matrix[j - 1][i] + 1,
          matrix[j - 1][i - 1] + indicator
        );
      }
    }

    return matrix[str2.length][str1.length];
  }

  /**
   * Calculate word overlap similarity
   */
  wordOverlapSimilarity(text1, text2) {
    const words1 = text1.split(/\s+/);
    const words2 = text2.split(/\s+/);

    const commonWords = words1.filter(word => words2.includes(word));
    const totalWords = Math.max(words1.length, words2.length);

    return totalWords > 0 ? commonWords.length / totalWords : 0;
  }

  /**
   * Calculate n-gram similarity
   */
  ngramSimilarity(text1, text2, n = 2) {
    const ngrams1 = this.getNgrams(text1, n);
    const ngrams2 = this.getNgrams(text2, n);

    const set1 = new Set(ngrams1);
    const set2 = new Set(ngrams2);

    const intersection = new Set([...set1].filter(x => set2.has(x)));
    const union = new Set([...set1, ...set2]);

    return union.size > 0 ? intersection.size / union.size : 0;
  }

  /**
   * Get n-grams from text
   */
  getNgrams(text, n) {
    const ngrams = [];
    for (let i = 0; i <= text.length - n; i++) {
      ngrams.push(text.substring(i, i + n));
    }
    return ngrams;
  }

  /**
   * Safely evaluate mathematical expressions
   */
  evaluateExpression(expression) {
    // Basic safety check - only allow numbers, operators, and whitespace
    if (!/^[0-9+\-*/.() ]+$/.test(expression)) {
      throw new Error('Invalid characters in expression');
    }

    try {
      // Use Function constructor for safer evaluation than eval
      return Function(`"use strict"; return (${expression})`)();
    } catch (error) {
      throw new Error('Invalid mathematical expression');
    }
  }

  /**
   * Extract value from object using dot notation path
   */
  extractFromPath(obj, path) {
    return path.split('.').reduce((current, key) => {
      return current && current[key] !== undefined ? current[key] : undefined;
    }, obj);
  }

  /**
   * Maybe summarize API result if it's too large
   */
  async maybeSummarizeApiResult(
    result,
    parameters,
    summarizationConfig,
    agentApiKey
  ) {
    // Check if result needs summarization
    const resultStr = JSON.stringify(result);
    const maxLength = summarizationConfig.max_length || 2000;

    if (resultStr.length <= maxLength) {
      return result;
    }

    try {
      // Use summarization service
      const SummarizationService = require('./summarizationService');
      const summary = await SummarizationService.summarizeApiResult(
        result,
        parameters.url,
        agentApiKey
      );

      return {
        ...result,
        _summarized: true,
        _original_length: resultStr.length,
        summary,
      };
    } catch (error) {
      console.error('Failed to summarize API result:', error.message);
      return result;
    }
  }

  /**
   * Calculate cosine similarity between two embedding vectors
   */
  cosineSimilarity(vectorA, vectorB) {
    if (!vectorA || !vectorB || vectorA.length !== vectorB.length) {
      return 0;
    }

    let dotProduct = 0;
    let normA = 0;
    let normB = 0;

    for (let i = 0; i < vectorA.length; i++) {
      dotProduct += vectorA[i] * vectorB[i];
      normA += vectorA[i] * vectorA[i];
      normB += vectorB[i] * vectorB[i];
    }

    if (normA === 0 || normB === 0) {
      return 0;
    }

    return dotProduct / (Math.sqrt(normA) * Math.sqrt(normB));
  }

  /**
   * Calculate penalty for potentially opposite meanings (e.g., check in vs check out)
   */
  calculateNegationPenalty(text1, text2) {
    const opposites = [
      ['in', 'out'],
      ['on', 'off'],
      ['start', 'end'],
      ['begin', 'finish'],
      ['open', 'close'],
      ['enter', 'exit'],
      ['arrive', 'depart'],
      ['login', 'logout'],
      ['signin', 'signout'],
      ['checkin', 'checkout'],
      ['upload', 'download'],
      ['import', 'export'],
      ['enable', 'disable'],
      ['activate', 'deactivate'],
      ['connect', 'disconnect'],
      ['lock', 'unlock'],
      ['show', 'hide'],
      ['expand', 'collapse'],
      ['increase', 'decrease'],
      ['add', 'remove'],
      ['create', 'delete'],
      ['save', 'cancel'],
      ['accept', 'reject'],
      ['allow', 'deny'],
      ['grant', 'revoke'],
      ['install', 'uninstall'],
      ['freeze', 'unfreeze'],
      ['subscribe', 'unsubscribe'],
    ];

    const words1 = text1.toLowerCase().split(/\s+/);
    const words2 = text2.toLowerCase().split(/\s+/);

    for (const [word1, word2] of opposites) {
      const hasWord1InText1 = words1.some(w => w.includes(word1));
      const hasWord2InText1 = words1.some(w => w.includes(word2));
      const hasWord1InText2 = words2.some(w => w.includes(word1));
      const hasWord2InText2 = words2.some(w => w.includes(word2));

      // If one text contains word1 and the other contains word2 (opposites)
      if (
        (hasWord1InText1 && hasWord2InText2) ||
        (hasWord2InText1 && hasWord1InText2)
      ) {
        // Strong penalty for opposite words
        return 0.4;
      }
    }

    return 0;
  }

  /**
   * Calculate context bonus for related concepts
   */
  calculateContextBonus(text1, text2) {
    const contextGroups = [
      // Hotel/accommodation contexts
      ['check', 'room', 'hotel', 'guest', 'stay', 'reservation', 'booking'],
      ['wifi', 'internet', 'connection', 'network', 'password'],
      ['breakfast', 'food', 'meal', 'restaurant', 'dining', 'eat'],
      ['pool', 'swimming', 'water', 'swim', 'deck'],
      ['parking', 'car', 'vehicle', 'garage', 'valet'],
      ['towel', 'linen', 'clean', 'housekeeping', 'service'],
      ['key', 'card', 'access', 'door', 'lock', 'unlock'],
      ['checkout', 'checkin', 'arrival', 'departure', 'time'],
      ['gym', 'fitness', 'exercise', 'workout', 'equipment'],
      ['pet', 'animal', 'dog', 'cat', 'allowed', 'policy'],
      // Technical contexts
      ['api', 'endpoint', 'request', 'response', 'data'],
      ['database', 'query', 'table', 'record', 'sql'],
      ['authentication', 'login', 'password', 'user', 'account'],
      ['error', 'bug', 'issue', 'problem', 'fix', 'solve'],
      ['file', 'upload', 'download', 'document', 'attachment'],
    ];

    const words1 = text1.toLowerCase().split(/\s+/);
    const words2 = text2.toLowerCase().split(/\s+/);

    for (const group of contextGroups) {
      const matches1 = words1.filter(word =>
        group.some(
          contextWord =>
            word.includes(contextWord) || contextWord.includes(word)
        )
      ).length;
      const matches2 = words2.filter(word =>
        group.some(
          contextWord =>
            word.includes(contextWord) || contextWord.includes(word)
        )
      ).length;

      if (matches1 > 0 && matches2 > 0) {
        // Bonus based on how many context words match
        const totalMatches = matches1 + matches2;
        return Math.min(0.2, totalMatches * 0.05);
      }
    }

    return 0;
  }

  /**
   * RAG search tool handler - searches indexed knowledge base
   */
  /**
   * RAG search tool handler - searches indexed knowledge base
   */
  async ragSearchHandler(parameters, config) {
    const {
      query,
      limit = 10,
      threshold = 0.7,
      search_type = 'semantic', // 'semantic', 'hybrid', 'keyword'
      brands = [],
      models = [],
      themes = [],
      sentiment = null,
      include_metadata = true,
    } = parameters;

    const startTime = Date.now();

    if (!query) {
      throw new Error('Query parameter is required for RAG search');
    }

    // Scope comes only from the agent config; LLM-supplied parameters must never widen it
    const organizationId = config.organization_id;
    const projectId = config.project_id;

    if (!organizationId || !projectId) {
      throw new Error(
        'Organization and project context required for RAG search'
      );
    }

    // Fallback only: ragService prefers each knowledge base's own embedding key
    const apiKeyId = config._agent_api_key_id || null;

    console.log('🔍 RAG Search Handler', {
      search_type,
      limit,
      organizationId,
      projectId,
      knowledge_base_ids: config.knowledge_base_ids || [],
    });

    const runSearch = async knowledgeBaseId => {
      switch (search_type) {
        case 'hybrid':
          return ragService.hybridSearch(
            query,
            organizationId,
            projectId,
            apiKeyId,
            {
              limit,
              brands,
              models,
              themes,
              sentiment,
              semanticWeight: config.semantic_weight || 0.7,
              keywordWeight: config.keyword_weight || 0.3,
              knowledgeBaseId,
            }
          );

        case 'keyword': {
          const keywordResults = await ragService.keywordSearch(
            query,
            organizationId,
            projectId,
            { brands, models, themes, sentiment, knowledgeBaseId }
          );
          return {
            query,
            results: keywordResults.slice(0, limit).map(result => ({
              id: result.id,
              content: result.content,
              similarity: result.similarity,
              metadata: include_metadata ? result.metadata : undefined,
            })),
            total_results: keywordResults.length,
            search_method: 'keyword',
          };
        }

        default: // semantic
          return ragService.searchSimilar(
            query,
            organizationId,
            projectId,
            apiKeyId,
            {
              limit,
              threshold,
              filters: { brands, models, themes, sentiment },
              includeMetadata: include_metadata,
              knowledgeBaseId,
            }
          );
      }
    };

    try {
      const knowledgeBaseIds = await this.resolveRagKnowledgeBaseIds(
        config.knowledge_base_ids,
        organizationId,
        projectId
      );

      let searchResults;
      if (knowledgeBaseIds.length <= 1) {
        searchResults = await runSearch(knowledgeBaseIds[0] || null);
      } else {
        const perKb = await Promise.all(knowledgeBaseIds.map(runSearch));
        const score = r => r.finalScore ?? r.similarity ?? 0;
        const merged = perKb
          .flatMap(r => r.results || [])
          .sort((a, b) => score(b) - score(a));
        searchResults = {
          query,
          results: merged.slice(0, limit),
          total_results: perKb.reduce((n, r) => n + (r.total_results || 0), 0),
          search_method: perKb[0].search_method,
        };
        const errors = perKb.filter(r => r.error).map(r => r.error);
        if (errors.length === perKb.length) {
          searchResults.error = errors[0];
        }
      }

      searchResults.execution_time_ms = Date.now() - startTime;

      if (config.include_stats) {
        const scopes = knowledgeBaseIds.length ? knowledgeBaseIds : [null];
        const stats = await Promise.all(
          scopes.map(kbId =>
            ragService.getStats(organizationId, projectId, kbId)
          )
        );
        searchResults.knowledge_base_stats =
          stats.length === 1
            ? stats[0]
            : {
                total_documents: stats.reduce(
                  (n, s) => n + (s.total_documents || 0),
                  0
                ),
                indexed_range: null,
              };
      }

      console.log('🔍 RAG Search Handler - Complete:', {
        results_count: searchResults.results?.length || 0,
        execution_time: searchResults.execution_time_ms,
      });

      return searchResults;
    } catch (error) {
      console.error('❌ RAG search error:', error);
      console.error('❌ Error details:', {
        message: error.message,
        stack: error.stack,
        query,
        organizationId,
        projectId,
        apiKeyId,
        search_type,
      });

      return {
        query,
        results: [],
        total_results: 0,
        success: false,
        error: error.message,
        execution_time_ms: Date.now() - startTime,
      };
    }
  }

  /**
   * Resolve the agent's configured isolated knowledge bases.
   * Returns [] for the project-wide KB (default). Throws if isolated KBs are
   * configured but none are valid, so an isolated agent never falls back to the project KB.
   */
  async resolveRagKnowledgeBaseIds(configuredIds, organizationId, projectId) {
    const requested = Array.isArray(configuredIds)
      ? [...new Set(configuredIds.filter(id => typeof id === 'string' && id))]
      : [];
    if (requested.length === 0) {
      return [];
    }

    const found = await KnowledgeBase.find({
      _id: { $in: requested },
      organization_id: organizationId,
      project_id: projectId,
    })
      .select('_id')
      .lean();

    if (found.length === 0) {
      throw new Error(
        'None of the knowledge bases configured for this agent exist'
      );
    }
    return found.map(kb => kb._id);
  }

  /**
   * Human handoff tool handler
   */
  async humanHandoffHandler(parameters, config) {
    const {
      reason,
      urgency = 'medium',
      context_summary,
      handoff_message,
    } = parameters;

    if (!reason) {
      throw new Error('Reason parameter is required for human handoff request');
    }

    console.log('Human handoff request received:', {
      reason,
      urgency,
      context_summary,
      handoff_message,
    });

    try {
      // Gating: if require_online_operator is enabled, check availability
      if (config.require_online_operator && config.project_id) {
        const ExternalOperator = require('../models/ExternalOperator');
        const onlineCount = await ExternalOperator.countDocuments({
          project: config.project_id,
          status: 'online',
        });

        if (onlineCount === 0) {
          throw new Error(
            'No human operators are currently available. Please try again later or continue the conversation with the AI assistant.'
          );
        }

      }

      // Import Conversation model
      const Conversation = require('../models/Conversation');

      // Get conversation context from config (should be passed from agent execution)
      const { conversation_id, agent_id } = config;

      console.log(
        'Extracted from config - conversation_id:',
        conversation_id,
        'agent_id:',
        agent_id
      );

      if (!conversation_id) {
        // For now, we'll create a record anyway but log the limitation
        console.warn(
          'No conversation ID provided for handoff request - creating generic handoff record'
        );

        // We could store this in a separate handoff requests collection for manual review
        console.log(
          `HANDOFF REQUEST: Agent requested human intervention. Reason: ${reason}, Urgency: ${urgency}`
        );

        return {
          success: true,
          result:
            'Human handoff request logged (conversation ID not available)',
          handoff_requested: true,
          conversation_status: 'handoff_requested',
          note: 'This handoff request was logged but could not be linked to a specific conversation',
        };
      }

      // Find the conversation
      const conversation = await Conversation.findById(conversation_id);
      if (!conversation) {
        throw new Error('Conversation not found for handoff request');
      }

      // Request handoff
      await conversation.requestHandoff(
        'agent',
        reason,
        urgency,
        context_summary
      );

      // Fire handoff webhook if configured (non-blocking)
      const webhookUrl = config.handoff_webhook_url;
      if (webhookUrl) {
        const webhookSecret = config.handoff_webhook_secret || null;
        const webhookPayload = {
          event: 'handoff_requested',
          conversation_id,
          agent_id,
          reason,
          urgency,
          context_summary: context_summary || null,
          timestamp: new Date().toISOString(),
        };
        this._fireHandoffWebhook(webhookUrl, webhookPayload, webhookSecret);
      }

      // Use custom handoff message if provided, otherwise use default
      const defaultMessage =
        'I understand this requires specialized assistance. Let me connect you with one of our team members who can better help you with this. Please wait a moment.';

      const messageContent = handoff_message || defaultMessage;

      // Return the handoff result with suggested message
      // The agent execution flow will add the actual message to avoid duplicates
      return {
        success: true,
        result: 'Human handoff requested successfully',
        handoff_requested: true,
        conversation_status: 'handoff_requested',
        suggested_message: messageContent,
      };
    } catch (error) {
      console.error('Human handoff request failed:', error.message);
      throw new Error(`Failed to request human handoff: ${error.message}`);
    }
  }

  /**
   * Fire a webhook for human handoff events.
   * Runs fire-and-forget; errors are logged but never propagate to the caller.
   *
   * @param {string} url     - Webhook endpoint URL
   * @param {Object} payload - JSON payload to POST
   * @param {string|null} secret - Optional HMAC-SHA256 signing secret
   */
  _fireHandoffWebhook(url, payload, secret) {
    const axios = require('axios');
    const crypto = require('crypto');

    const body = JSON.stringify(payload);
    const headers = { 'Content-Type': 'application/json' };

    if (secret) {
      const signature = crypto
        .createHmac('sha256', secret)
        .update(body)
        .digest('hex');
      headers['X-Webhook-Signature'] = `sha256=${signature}`;
    }

    axios
      .post(url, payload, { headers, timeout: 10000 })
      .then(() => {
        console.log(`[Handoff Webhook] Successfully delivered to ${url}`);
      })
      .catch(err => {
        console.error(
          `[Handoff Webhook] Failed to deliver to ${url}:`,
          err.message
        );
      });
  }

  /**
   * Google Calendar tool handler
   */
  async googleCalendarHandler(parameters, config) {
    const startTime = Date.now();
    const {
      action,
      calendar_id = config.calendar_id || 'primary',
      access_token: paramAccessToken,
      refresh_token: paramRefreshToken,
      // Event parameters
      summary,
      description,
      location,
      start_time,
      end_time,
      timezone = config.timezone || 'UTC',
      attendees,
      // Query parameters
      time_min,
      time_max,
      max_results = 10,
      // Event ID
      event_id,
      // Free slots parameters
      duration_minutes,
    } = parameters;

    if (!action) {
      throw new Error('Action parameter is required for Google Calendar tool');
    }

    // Get access token from parameters or agent config
    let access_token = paramAccessToken;
    let refresh_token = paramRefreshToken;

    // If tokens not in parameters, try to get from agent config (encrypted)
    if (!access_token && config.encrypted_access_token) {
      const encryptionUtil = require('../utils/encryption');
      access_token = encryptionUtil.decrypt(config.encrypted_access_token);
    }

    if (!refresh_token && config.encrypted_refresh_token) {
      const encryptionUtil = require('../utils/encryption');
      refresh_token = encryptionUtil.decrypt(config.encrypted_refresh_token);
    }

    if (!access_token) {
      throw new Error(
        'Access token is required for Google Calendar authentication. ' +
          'Please configure the Google Calendar tool with OAuth tokens or provide access_token in parameters.'
      );
    }

    try {
      const { google } = require('googleapis');

      // Set up OAuth2 client with proper credentials for token refresh
      const oauth2Client = new google.auth.OAuth2(
        process.env.CALENDAR_GOOGLE_CLIENT_ID,
        process.env.CALENDAR_GOOGLE_CLIENT_SECRET,
        process.env.CALENDAR_GOOGLE_REDIRECT_URI ||
          'http://localhost:3000/auth/google/callback'
      );

      oauth2Client.setCredentials({
        access_token,
        refresh_token,
      });

      // Set up token refresh handler
      oauth2Client.on('tokens', tokens => {
        console.log('Google Calendar: OAuth tokens refreshed');
        if (tokens.access_token) {
          access_token = tokens.access_token;
          // Note: If refresh_token is provided in the response, we should update it
          // However, this requires updating the agent configuration which we'll skip for now
          // to avoid permission issues during tool execution
        }
      });

      const calendar = google.calendar({ version: 'v3', auth: oauth2Client });

      let result;

      switch (action) {
        case 'create_event':
          result = await this.createCalendarEvent(calendar, calendar_id, {
            summary,
            description,
            location,
            start_time,
            end_time,
            timezone,
            attendees,
          });
          break;

        case 'list_events':
          result = await this.listCalendarEvents(calendar, calendar_id, {
            time_min,
            time_max,
            max_results,
          });
          break;

        case 'get_event':
          if (!event_id) {
            throw new Error('Event ID is required for get_event action');
          }
          result = await this.getCalendarEvent(calendar, calendar_id, event_id);
          break;

        case 'update_event':
          if (!event_id) {
            throw new Error('Event ID is required for update_event action');
          }
          result = await this.updateCalendarEvent(
            calendar,
            calendar_id,
            event_id,
            {
              summary,
              description,
              location,
              start_time,
              end_time,
              timezone,
              attendees,
            }
          );
          break;

        case 'delete_event':
          if (!event_id) {
            throw new Error('Event ID is required for delete_event action');
          }
          result = await this.deleteCalendarEvent(
            calendar,
            calendar_id,
            event_id
          );
          break;

        case 'find_free_slots':
          if (!duration_minutes) {
            throw new Error(
              'Duration in minutes is required for find_free_slots action'
            );
          }
          result = await this.findFreeSlots(calendar, calendar_id, {
            time_min,
            time_max,
            duration_minutes,
            timezone,
          });
          break;

        default:
          throw new Error(`Unsupported action: ${action}`);
      }

      const executionTime = Date.now() - startTime;

      return {
        success: true,
        action,
        ...result,
        calendar_id,
        user_email: config.user_email || null,
        execution_time_ms: executionTime,
      };
    } catch (error) {
      const executionTime = Date.now() - startTime;

      // Handle specific Google API errors
      let errorMessage = error.message;
      let errorCode = null;

      if (error.response && error.response.data && error.response.data.error) {
        errorCode = error.response.data.error.code;
        errorMessage = error.response.data.error.message || errorMessage;

        // Provide helpful context for common errors
        if (
          errorCode === 401 ||
          errorMessage.includes('invalid_grant') ||
          errorMessage.includes('invalid_request')
        ) {
          errorMessage = `Authentication failed: ${errorMessage}. The access token may have expired. Please re-authorize the Google Calendar connection by visiting your account settings and reconnecting your Google account.`;
        } else if (errorCode === 403) {
          errorMessage = `Permission denied: ${errorMessage}. Make sure the Google account has granted calendar access permissions.`;
        } else if (errorCode === 404) {
          errorMessage = `Not found: ${errorMessage}. The event or calendar may not exist.`;
        }
      }

      console.error(
        'Google Calendar error:',
        errorMessage,
        error.response?.data || ''
      );

      return {
        success: false,
        action,
        error: errorMessage,
        error_code: errorCode,
        calendar_id,
        execution_time_ms: executionTime,
      };
    }
  }

  /**
   * Create a calendar event
   */
  async createCalendarEvent(calendar, calendarId, eventData) {
    const {
      summary,
      description,
      location,
      start_time,
      end_time,
      timezone,
      attendees,
    } = eventData;

    if (!summary) {
      throw new Error('Event summary (title) is required');
    }

    if (!start_time || !end_time) {
      throw new Error('Start time and end time are required');
    }

    const event = {
      summary,
      description,
      location,
      start: {
        dateTime: start_time,
        timeZone: timezone,
      },
      end: {
        dateTime: end_time,
        timeZone: timezone,
      },
    };

    // Add attendees if provided
    if (attendees && attendees.length > 0) {
      event.attendees = attendees.map(email => ({ email }));
      event.sendUpdates = 'all'; // Send email invitations
    }

    const response = await calendar.events.insert({
      calendarId,
      resource: event,
      sendUpdates: attendees && attendees.length > 0 ? 'all' : 'none',
    });

    return {
      event: this.formatCalendarEvent(response.data),
      message: 'Event created successfully',
    };
  }

  /**
   * List calendar events
   */
  async listCalendarEvents(calendar, calendarId, queryParams) {
    const { time_min, time_max, max_results } = queryParams;

    const params = {
      calendarId,
      maxResults: max_results,
      singleEvents: true,
      orderBy: 'startTime',
    };

    if (time_min) {
      params.timeMin = time_min;
    } else {
      // Default to current time
      params.timeMin = new Date().toISOString();
    }

    if (time_max) {
      params.timeMax = time_max;
    }

    const response = await calendar.events.list(params);
    const events = response.data.items || [];

    return {
      events: events.map(event => this.formatCalendarEvent(event)),
      total_events: events.length,
      message: `Found ${events.length} event(s)`,
    };
  }

  /**
   * Get a specific calendar event
   */
  async getCalendarEvent(calendar, calendarId, eventId) {
    // Validate event ID format
    if (!eventId || eventId.includes(' ') || eventId.length < 10) {
      throw new Error(
        `Invalid event_id format: "${eventId}". ` +
          'Event IDs should be long strings without spaces. ' +
          'Please use list_events to get the correct event_id.'
      );
    }

    const response = await calendar.events.get({
      calendarId,
      eventId,
    });

    return {
      event: this.formatCalendarEvent(response.data),
      message: 'Event retrieved successfully',
    };
  }

  /**
   * Update a calendar event
   */
  async updateCalendarEvent(calendar, calendarId, eventId, eventData) {
    const {
      summary,
      description,
      location,
      start_time,
      end_time,
      timezone,
      attendees,
    } = eventData;

    // Validate event ID format
    if (!eventId || eventId.includes(' ') || eventId.length < 10) {
      throw new Error(
        `Invalid event_id format: "${eventId}". ` +
          'Event IDs should be long strings without spaces. ' +
          'Please use list_events to get the correct event_id.'
      );
    }

    // First, get the existing event
    const existingEvent = await calendar.events.get({
      calendarId,
      eventId,
    });

    // Prepare update with existing data as defaults
    const event = { ...existingEvent.data };

    if (summary !== undefined) event.summary = summary;
    if (description !== undefined) event.description = description;
    if (location !== undefined) event.location = location;

    if (start_time !== undefined) {
      event.start = {
        dateTime: start_time,
        timeZone: timezone,
      };
    }

    if (end_time !== undefined) {
      event.end = {
        dateTime: end_time,
        timeZone: timezone,
      };
    }

    if (attendees !== undefined) {
      event.attendees = attendees.map(email => ({ email }));
    }

    const response = await calendar.events.update({
      calendarId,
      eventId,
      resource: event,
      sendUpdates:
        event.attendees && event.attendees.length > 0 ? 'all' : 'none',
    });

    return {
      event: this.formatCalendarEvent(response.data),
      message: 'Event updated successfully',
    };
  }

  /**
   * Delete a calendar event
   */
  async deleteCalendarEvent(calendar, calendarId, eventId) {
    // Validate event ID format
    if (!eventId || eventId.includes(' ') || eventId.length < 10) {
      throw new Error(
        `Invalid event_id format: "${eventId}". ` +
          'Event IDs should be long strings without spaces. ' +
          'Please use list_events to get the correct event_id.'
      );
    }

    await calendar.events.delete({
      calendarId,
      eventId,
      sendUpdates: 'all', // Notify attendees
    });

    return {
      event_id: eventId,
      message: 'Event deleted successfully',
    };
  }

  /**
   * Find free time slots in the calendar
   */
  async findFreeSlots(calendar, calendarId, slotParams) {
    const { time_min, time_max, duration_minutes, timezone } = slotParams;

    // Set default time range if not provided
    const startTime = time_min ? new Date(time_min) : new Date();
    const endTime = time_max
      ? new Date(time_max)
      : new Date(Date.now() + 7 * 24 * 60 * 60 * 1000); // 7 days from now

    // Get all events in the time range
    const response = await calendar.events.list({
      calendarId,
      timeMin: startTime.toISOString(),
      timeMax: endTime.toISOString(),
      singleEvents: true,
      orderBy: 'startTime',
    });

    const events = response.data.items || [];
    const freeSlots = [];

    // Working hours: 9 AM to 5 PM (can be made configurable)
    const workingHoursStart = 9; // 9 AM
    const workingHoursEnd = 17; // 5 PM

    // Iterate through each day in the range
    let currentDay = new Date(startTime);
    currentDay.setHours(workingHoursStart, 0, 0, 0);

    while (currentDay < endTime) {
      const dayEnd = new Date(currentDay);
      dayEnd.setHours(workingHoursEnd, 0, 0, 0);

      // Skip weekends (optional - can be configured)
      if (currentDay.getDay() !== 0 && currentDay.getDay() !== 6) {
        let slotStart = new Date(currentDay);

        // Find free slots within this day
        const dayEvents = events.filter(event => {
          const eventStart = new Date(event.start.dateTime || event.start.date);
          return eventStart.toDateString() === currentDay.toDateString();
        });

        for (const event of dayEvents) {
          const eventStart = new Date(event.start.dateTime || event.start.date);
          const eventEnd = new Date(event.end.dateTime || event.end.date);

          // Check if there's a gap before this event
          const gapMinutes = (eventStart - slotStart) / (1000 * 60);
          if (gapMinutes >= duration_minutes) {
            freeSlots.push({
              start: slotStart.toISOString(),
              end: new Date(
                slotStart.getTime() + duration_minutes * 60 * 1000
              ).toISOString(),
              duration_minutes,
            });
          }

          // Move slot start to after this event
          slotStart = new Date(Math.max(slotStart, eventEnd));
        }

        // Check for free slot at the end of the day
        const remainingMinutes = (dayEnd - slotStart) / (1000 * 60);
        if (remainingMinutes >= duration_minutes && slotStart < dayEnd) {
          freeSlots.push({
            start: slotStart.toISOString(),
            end: new Date(
              slotStart.getTime() + duration_minutes * 60 * 1000
            ).toISOString(),
            duration_minutes,
          });
        }
      }

      // Move to next day
      currentDay.setDate(currentDay.getDate() + 1);
      currentDay.setHours(workingHoursStart, 0, 0, 0);
    }

    return {
      free_slots: freeSlots.slice(0, 20), // Return max 20 slots
      total_slots_found: freeSlots.length,
      duration_minutes,
      timezone,
      message: `Found ${freeSlots.length} available time slot(s)`,
    };
  }

  /**
   * Format calendar event for consistent output
   */
  formatCalendarEvent(event) {
    return {
      id: event.id,
      summary: event.summary,
      description: event.description || '',
      location: event.location || '',
      start: event.start?.dateTime || event.start?.date,
      end: event.end?.dateTime || event.end?.date,
      timezone: event.start?.timeZone || '',
      attendees:
        event.attendees?.map(a => ({
          email: a.email,
          responseStatus: a.responseStatus,
        })) || [],
      htmlLink: event.htmlLink,
      status: event.status,
      created: event.created,
      updated: event.updated,
    };
  }

  // ===== PRESENTATION TOOL HANDLERS =====

  async createPresentationHandler(parameters, config) {
    const PptxGenJS = require('pptxgenjs');
    const { title, author, theme_color, layout = 'LAYOUT_16x9' } = parameters;

    const pptx = new PptxGenJS();
    pptx.layout = layout;
    pptx.title = title;
    if (author) pptx.author = author;
    if (theme_color) pptx.theme = { headFontColor: theme_color };

    const sessionId = uuidv4();
    this.presentationSessions.set(sessionId, {
      pptx,
      slides: [],
      audioFiles: [],
      totalAudioCost: 0,
      branding: {},
      createdAt: new Date(),
    });

    return {
      session_id: sessionId,
      message: `Presentation "${title}" created. session_id is "${sessionId}". You MUST use this exact session_id value in every subsequent add_slide and save_presentation call.`,
    };
  }

  async addSlideHandler(parameters, config) {
    // Flatten 'slide' wrapper — LLM often nests everything inside a 'slide' key
    const p = parameters.slide ? { ...parameters, ...parameters.slide } : parameters;

    const session_id     = p.session_id;
    const layout_type    = p.layout_type || 'content';
    const generate_audio = p.generate_audio || false;

    // Flatten any nested 'content' wrapper the LLM sometimes produces
    const contentObj = p.content || {};

    const title    = p.title    || contentObj.title    || '';
    const subtitle = p.subtitle || contentObj.subtitle || null;
    const notes    = p.notes    || p.speaker_notes || contentObj.notes || null;
    const design   = p.design   || {};

    // Bullets: top-level or nested in content{}
    const bullets = p.bullets || p.bullet_points || contentObj.bullets || [];

    // For big_fact: LLM sometimes puts the short stat in content.fact and uses title for the sentence
    const bigFactStat  = (layout_type === 'big_fact' && contentObj.fact) ? contentObj.fact  : title;
    const bigFactLabel = (layout_type === 'big_fact' && contentObj.fact) ? (subtitle || title) : subtitle;

    const session = this.presentationSessions.get(session_id);
    if (!session) {
      throw new Error(`Presentation session "${session_id}" not found. Call create_presentation first.`);
    }

    // Auto-apply logo if the LLM passed logo_url directly on add_slide instead of calling set_presentation_logo
    const inlineLogo = p.logo_url || contentObj.logo_url;
    if (inlineLogo && !session.branding.logo) {
      session.branding.logo = { url: inlineLogo, position: 'bottom-right', w: 1.2, h: 0.5, transparency: 0 };
    }

    // ── Resolve design tokens ──────────────────────────────────────────────
    // Strip any # prefix — pptxgenjs expects bare hex (e.g. “1E293B” not “#1E293B”)
    const stripHex = c => String(c || '').replace(/^#/, '');

    const bg          = stripHex(design.background_color || design.bg_color         || '1E293B');
    const titleColor  = stripHex(design.title_color      || design.heading_color    || 'F1F5F9');
    const textColor   = stripHex(design.text_color       || design.body_color       || '94A3B8');
    const accentColor = stripHex(design.accent_color     || design.highlight_color  || '38BDF8');
    const titleSize   = design.title_font_size  || design.title_size || (layout_type === 'title_slide' ? 44 : 36);
    const textSize    = design.text_font_size   || design.body_size  || 16;
    const align       = design.align            || (layout_type === 'title_slide' ? 'center' : 'left');
    const titleFont   = design.title_font       || design.heading_font || 'Trebuchet MS';
    const bodyFont    = design.body_font        || design.text_font    || 'Calibri';

    const W = 10;     // slide width  in inches (LAYOUT_16x9 = 10” × 5.625”)
    const H = 5.625;  // slide height in inches

    const slide = session.pptx.addSlide();
    slide.background = { color: bg };

    // Optional gradient background — rendered as a full-bleed shape on top of the solid bg
    if (design.gradient_from && design.gradient_to) {
      slide.addShape(session.pptx.ShapeType.rect, {
        x: 0, y: 0, w: W, h: H,
        fill: {
          type: 'gradient',
          color: [stripHex(design.gradient_from), stripHex(design.gradient_to)],
          angle: design.gradient_angle || 135,
        },
        line: { color: bg },
      });
    }

    // Optional full-bleed background image — applied after solid/gradient so it sits on top
    if (design.background_image) {
      slide.addImage({ path: design.background_image, x: 0, y: 0, w: W, h: H, sizing: { type: 'cover', w: W, h: H } });
      // Semi-transparent dark overlay so text stays legible
      slide.addShape(session.pptx.ShapeType.rect, {
        x: 0, y: 0, w: W, h: H,
        fill: { color: '000000', transparency: 45 },
        line: { type: 'none' },
      });
    }

    // ── Layout renderers ───────────────────────────────────────────────────

    if (layout_type === 'title_slide') {
      // Modern split layout: accent color block on left ~35%, dark content on right
      const splitX = W * 0.34;
      slide.addShape(session.pptx.ShapeType.rect, {
        x: 0, y: 0, w: splitX, h: H,
        fill: { color: accentColor }, line: { color: accentColor },
      });
      slide.addText(title, {
        x: splitX + 0.45, y: 0.9, w: W - splitX - 0.65, h: 2.4,
        fontSize: titleSize, bold: true, color: titleColor, align: 'left',
        fontFace: titleFont, valign: 'middle',
      });
      if (subtitle) {
        slide.addText(subtitle, {
          x: splitX + 0.45, y: 3.5, w: W - splitX - 0.65, h: 0.85,
          fontSize: 18, color: textColor, align: 'left',
          fontFace: bodyFont,
        });
      }

    } else if (layout_type === 'section_header') {
      // Full-bleed bg color + large centered title + subtle accent corner block
      slide.addShape(session.pptx.ShapeType.rect, {
        x: 0, y: 0, w: 0.4, h: H,
        fill: { color: accentColor }, line: { color: accentColor },
      });
      slide.addText(title, {
        x: 0.65, y: 1.4, w: W - 0.85, h: 1.9,
        fontSize: titleSize, bold: true, color: titleColor, align: 'left',
        fontFace: titleFont,
      });
      if (subtitle) {
        slide.addText(subtitle, {
          x: 0.65, y: 3.45, w: W - 0.85, h: 0.8,
          fontSize: 20, color: textColor, align: 'left',
          fontFace: bodyFont,
        });
      }

    } else if (layout_type === 'quote') {
      // Full-height left accent bar + large italic quote + right-aligned attribution
      slide.addShape(session.pptx.ShapeType.rect, {
        x: 0.5, y: 0.65, w: 0.12, h: 3.5,
        fill: { color: accentColor }, line: { color: accentColor },
      });
      slide.addText(`”${title}”`, {
        x: 0.85, y: 0.65, w: W - 1.15, h: 3.5,
        fontSize: titleSize, italic: true, color: titleColor, align: 'left',
        fontFace: titleFont, valign: 'middle',
      });
      if (subtitle) {
        slide.addText(`— ${subtitle}`, {
          x: 0.85, y: 4.3, w: W - 1.15, h: 0.65,
          fontSize: 14, color: accentColor, align: 'right',
          fontFace: bodyFont,
        });
      }

    } else if (layout_type === 'big_fact') {
      // Giant centered stat + supporting label below
      slide.addText(bigFactStat, {
        x: 0.5, y: 0.4, w: W - 1, h: 3.0,
        fontSize: 88, bold: true, color: accentColor, align: 'center',
        fontFace: titleFont, valign: 'middle',
      });
      if (bigFactLabel) {
        slide.addText(bigFactLabel, {
          x: 0.5, y: 3.55, w: W - 1, h: 1.1,
          fontSize: 22, color: textColor, align: 'center',
          fontFace: bodyFont,
        });
      }

    } else if (layout_type === 'two_column') {
      // Title + two equal columns; accent dot separates columns
      slide.addText(title, {
        x: 0.5, y: 0.22, w: W - 1, h: 0.78,
        fontSize: titleSize, bold: true, color: titleColor, align,
        fontFace: titleFont,
      });
      const colW = (W - 1.3) / 2;
      const leftBullets  = p.left_bullets  || p.left_column_bullets  || p.column_left  || contentObj.left_bullets  || contentObj.left_column_bullets  || contentObj.left_column?.bullets  || bullets.slice(0, Math.ceil(bullets.length / 2));
      const rightBullets = p.right_bullets || p.right_column_bullets || p.column_right || contentObj.right_bullets || contentObj.right_column_bullets || contentObj.right_column?.bullets || bullets.slice(Math.ceil(bullets.length / 2));
      if (leftBullets.length > 0) {
        slide.addText(leftBullets.map(t => ({ text: t, options: { bullet: true, fontSize: textSize, color: textColor, paraSpaceAfter: 12, fontFace: bodyFont } })), { x: 0.5, y: 1.15, w: colW, h: 4.1 });
      }
      if (rightBullets.length > 0) {
        slide.addText(rightBullets.map(t => ({ text: t, options: { bullet: true, fontSize: textSize, color: textColor, paraSpaceAfter: 12, fontFace: bodyFont } })), { x: 0.65 + colW, y: 1.15, w: colW, h: 4.1 });
      }
      // Vertical accent rule between columns
      slide.addShape(session.pptx.ShapeType.rect, {
        x: 0.57 + colW, y: 1.15, w: 0.03, h: 4.1,
        fill: { color: accentColor }, line: { color: accentColor },
      });

    } else {
      // ── Default: 'content' layout ──────────────────────────────────────
      // Thin accent strip on the left edge
      slide.addShape(session.pptx.ShapeType.rect, {
        x: 0, y: 0, w: 0.07, h: H,
        fill: { color: accentColor }, line: { color: accentColor },
      });
      // Title
      slide.addText(title, {
        x: 0.28, y: 0.3, w: W - 0.48, h: 0.85,
        fontSize: titleSize, bold: true, color: titleColor, align,
        fontFace: titleFont,
      });
      // Optional subtitle
      if (subtitle) {
        slide.addText(subtitle, {
          x: 0.28, y: 1.25, w: W - 0.48, h: 0.6,
          fontSize: textSize + 2, color: accentColor, align,
          fontFace: bodyFont,
        });
      }
      // Bullets
      if (bullets.length > 0) {
        const bulletY = subtitle ? 1.95 : 1.25;
        const bulletH = subtitle ? 3.45 : 4.1;
        slide.addText(
          bullets.map(t => ({ text: t, options: { bullet: true, fontSize: textSize, color: textColor, paraSpaceAfter: 12, align, fontFace: bodyFont } })),
          { x: 0.28, y: bulletY, w: W - 0.48, h: bulletH }
        );
      }
    }

    // Brand logo — rendered last so it sits on top of all content
    if (session.branding?.logo) {
      const logo = session.branding.logo;
      const margin = 0.15;
      let lx, ly;
      switch (logo.position) {
        case 'top-left':    lx = margin;                   ly = margin; break;
        case 'top-right':   lx = W - logo.w - margin;      ly = margin; break;
        case 'bottom-left': lx = margin;                   ly = H - logo.h - margin; break;
        default:            lx = W - logo.w - margin;      ly = H - logo.h - margin; // bottom-right
      }
      slide.addImage({
        path: logo.url,
        x: lx, y: ly, w: logo.w, h: logo.h,
        transparency: logo.transparency || 0,
      });
    }

    // Speaker notes
    if (notes) slide.addNotes(notes);

    const slideIndex = session.slides.length;
    session.slides.push({ title, notes, audioFile: null });

    let audioCost = 0;
    if (generate_audio && notes) {
      const audioResult = await this._attachAudioToSlide(session, slide, slideIndex, notes, config);
      audioCost = audioResult.cost;
    }

    return {
      slide_index: slideIndex,
      slide_count: session.slides.length,
      audio_cost: audioCost,
      message: `Slide ${slideIndex} "${title}" added (layout: ${layout_type}).${audioCost > 0 ? ` Audio $${audioCost.toFixed(5)}.` : ''}`,
    };
  }

  async generateSlideAudioHandler(parameters, config) {
    const { session_id, slide_index, provider, voice_id, model } = parameters;
    // Accept all naming variants the LLM produces
    const text = parameters.text || parameters.input || parameters.script || parameters.narration || parameters.content;

    if (!text) {
      throw new Error('generate_slide_audio requires a "text" parameter with the narration content.');
    }

    const session = this.presentationSessions.get(session_id);
    if (!session) {
      throw new Error(`Presentation session "${session_id}" not found.`);
    }
    if (slide_index < 0 || slide_index >= session.slides.length) {
      throw new Error(`Slide index ${slide_index} is out of range (${session.slides.length} slides).`);
    }

    // Re-access the pptx slide object via internal slides list — we need to add media
    // pptxgenjs exposes slides on pptx.slides array
    const pptxSlide = session.pptx.slides[slide_index];
    if (!pptxSlide) {
      throw new Error(`Could not access pptx slide object at index ${slide_index}.`);
    }

    const overrideConfig = {};
    if (provider) overrideConfig.provider = provider;
    if (voice_id) overrideConfig.voice_id = voice_id;
    if (model) overrideConfig.model = model;

    const result = await this._attachAudioToSlide(session, pptxSlide, slide_index, text, { ...config, ...overrideConfig });

    return {
      attached: true,
      characters_used: result.characters_used,
      cost: result.cost,
      provider: result.provider,
      model: result.model,
      message: `Audio attached to slide ${slide_index}. Cost: $${result.cost.toFixed(5)} (${result.characters_used} chars).`,
    };
  }

  async setPresentationLogoHandler(parameters, config) {
    const p = parameters.slide ? { ...parameters, ...parameters.slide } : parameters;
    const { session_id, logo_url, position = 'bottom-right', width = 1.2, height = 0.5, opacity = 0 } = p;

    const session = this.presentationSessions.get(session_id);
    if (!session) {
      throw new Error(`Presentation session "${session_id}" not found.`);
    }

    session.branding.logo = {
      url: logo_url,
      position,
      w: width,
      h: height,
      transparency: Math.min(100, Math.max(0, opacity)),
    };

    return { message: `Logo set. It will be placed at ${position} on every slide (${width}" × ${height}").` };
  }

  async savePresentationHandler(parameters, config) {
    const { session_id } = parameters;
    const filename = parameters.filename || parameters.file_name || `presentation_${Date.now()}`;

    const session = this.presentationSessions.get(session_id);
    if (!session) {
      throw new Error(`Presentation session "${session_id}" not found.`);
    }

    const safeFilename = filename.replace(/[^a-zA-Z0-9_\-]/g, '_');

    // Always write to a temp local path first (needed for OOXML injection)
    const tmpDir = path.join(process.cwd(), 'storage', 'presentations');
    fs.mkdirSync(tmpDir, { recursive: true });
    const filePath = path.join(tmpDir, `${safeFilename}.pptx`);

    await session.pptx.writeFile({ fileName: filePath });

    try {
      await this._injectAudioAutoplay(filePath, session.slides);
    } catch (err) {
      console.warn('[Presentation] Audio autoplay injection failed (non-fatal):', err.message);
    }

    // Clean up temp audio files
    for (const audioFile of session.audioFiles) {
      try { fs.unlinkSync(audioFile); } catch (_) { /* ignore */ }
    }

    this.presentationSessions.delete(session_id);

    // Try to upload to the org's S3 bucket
    let s3Key = null;
    let downloadUrl = null;
    if (config.organization_id) {
      try {
        const org = await Organization.findById(config.organization_id).select('media_storage').lean();
        const ms = org?.media_storage;
        if (ms?.enabled && ms?.credentials?.bucket) {
          const creds = ms.credentials;
          const accessKeyId = encryptionUtil.isEncrypted(creds.access_key_id)
            ? encryptionUtil.decrypt(creds.access_key_id)
            : creds.access_key_id;
          const secretAccessKey = encryptionUtil.isEncrypted(creds.secret_access_key)
            ? encryptionUtil.decrypt(creds.secret_access_key)
            : creds.secret_access_key;

          const clientConfig = {
            region: creds.region || 'us-east-1',
            credentials: { accessKeyId, secretAccessKey },
          };
          if (creds.endpoint) {
            clientConfig.endpoint = creds.endpoint;
            clientConfig.forcePathStyle = true;
          }

          const s3 = new S3Client(clientConfig);
          const keyParts = [ms.base_path, String(config.organization_id), 'presentations', `${safeFilename}.pptx`].filter(Boolean);
          s3Key = keyParts.join('/');

          const fileBuffer = fs.readFileSync(filePath);
          await s3.send(new PutObjectCommand({
            Bucket: creds.bucket,
            Key: s3Key,
            Body: fileBuffer,
            ContentType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
          }));

          console.log(`[Presentation] Uploaded to S3: ${s3Key}`);

          // Generate a 24-hour presigned download URL
          const getCmd = new GetObjectCommand({ Bucket: creds.bucket, Key: s3Key });
          downloadUrl = await getSignedUrl(s3, getCmd, { expiresIn: 86400 });

          // Remove local file after successful upload
          try { fs.unlinkSync(filePath); } catch (_) { /* ignore */ }
        }
      } catch (err) {
        console.warn('[Presentation] S3 upload failed (non-fatal), keeping local file:', err.message);
      }
    }

    const result = {
      slides_count: session.slides.length,
      total_audio_cost: session.totalAudioCost,
    };

    if (s3Key) {
      result.s3_key = s3Key;
      result.download_url = downloadUrl;
      result.message = `Presentation uploaded to S3 (${session.slides.length} slides). Download URL valid for 24 hours.`;
      result._output_file = {
        filename: `${safeFilename}.pptx`,
        s3_key: s3Key,
        download_url: downloadUrl,
        mime_type: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      };
    } else {
      result.file_path = filePath;
      result.message = `Presentation saved locally to ${filePath} (${session.slides.length} slides, total audio cost $${session.totalAudioCost.toFixed(5)}).`;
      result._output_file = {
        filename: `${safeFilename}.pptx`,
        file_path: filePath,
        mime_type: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      };
    }

    return result;
  }

  async _attachAudioToSlide(session, pptxSlide, slideIndex, text, config) {
    const provider = config.provider || 'openai';

    let apiKey = null;
    if (provider === 'elevenlabs' && config.elevenlabs_api_key) {
      try {
        apiKey = encryptionUtil.decrypt(config.elevenlabs_api_key);
      } catch (_) {
        apiKey = config.elevenlabs_api_key;
      }
    } else if (provider === 'openai' && config._agent_api_key) {
      const raw = config._agent_api_key;
      apiKey = typeof raw === 'string' ? raw : (raw.key ? encryptionUtil.decrypt(raw.key) : null);
    }

    if (!apiKey) {
      throw new Error(`No API key found for voice provider "${provider}". Configure the agent's tool parameters.`);
    }

    const result = await voiceService.synthesize(text, {
      provider,
      api_key: apiKey,
      voice_id: config.voice_id,
      model: config.model,
      meta: {
        agent_id: config.agent_id,
        organization_id: config.organization_id,
        project_id: config.project_id,
        execution_id: config.execution_id,
        use_case: 'presentation',
      },
    });

    // Write audio buffer to a temp file for pptxgenjs to embed
    const tmpFile = path.join(os.tmpdir(), `slide_audio_${uuidv4()}.mp3`);
    fs.writeFileSync(tmpFile, result.audioBuffer);
    session.audioFiles.push(tmpFile);
    session.totalAudioCost += result.cost;

    if (session.slides[slideIndex]) {
      session.slides[slideIndex].audioFile = tmpFile;
    }

    // Small audio icon tucked into bottom-right corner.
    // In PowerPoint: right-click the icon → Playback → Start: Automatically
    // to make it play without clicking.
    pptxSlide.addMedia({
      type: 'audio',
      path: tmpFile,
      x: 9.55, y: 5.25, w: 0.35, h: 0.35,
    });

    return result;
  }

  // ===== AUDIO AUTOPLAY (OOXML POST-PROCESSING) =====

  async _injectAudioAutoplay(filePath, slides) {
    const JSZip = require('jszip');
    const fileData = fs.readFileSync(filePath);
    const zip = await JSZip.loadAsync(fileData);

    let modified = false;

    for (let i = 0; i < slides.length; i++) {
      if (!slides[i] || !slides[i].audioFile) continue;

      const slideFileName = `ppt/slides/slide${i + 1}.xml`;
      const slideFile = zip.file(slideFileName);
      if (!slideFile) continue;

      const xml = await slideFile.async('string');
      const shapeId = this._extractAudioShapeId(xml);
      if (!shapeId) {
        console.warn(`[Autoplay] Could not find audio shape ID in slide ${i + 1}`);
        continue;
      }

      // Remove any existing <p:timing> block then inject autoplay timing
      let newXml = xml.replace(/<p:timing>[\s\S]*?<\/p:timing>/, '');
      newXml = newXml.replace('</p:sld>', `${this._buildAutoplayTimingXml(shapeId)}</p:sld>`);

      zip.file(slideFileName, newXml);
      modified = true;
      console.log(`[Autoplay] Injected timing for slide ${i + 1} (shape ${shapeId})`);
    }

    if (modified) {
      const newData = await zip.generateAsync({
        type: 'nodebuffer',
        compression: 'DEFLATE',
        compressionOptions: { level: 6 },
      });
      fs.writeFileSync(filePath, newData);
    }
  }

  _extractAudioShapeId(xml) {
    // Find <p:audioFile in the XML, then search backward for the nearest <p:cNvPr id="X"
    // Structure: <p:cNvPr id="N" .../> ... <p:audioFile r:link="rIdX"/>
    const audioIdx = xml.indexOf('<p:audioFile');
    if (audioIdx === -1) return null;
    const before = xml.substring(0, audioIdx);
    const match = before.match(/[\s\S]*<p:cNvPr\s+id="(\d+)"/);
    return match ? parseInt(match[1]) : null;
  }

  _buildAutoplayTimingXml(shapeId) {
    // delay="0" on the outer par under mainSeq = autoplay on slide entry (no click needed)
    return (
      '<p:timing>' +
      '<p:tnLst><p:par>' +
      '<p:cTn id="1" dur="indefinite" restart="whenNotActive" nodeType="tmRoot">' +
      '<p:childTnLst><p:seq concurrent="1" nextAc="seek">' +
      '<p:cTn id="2" dur="indefinite" nodeType="mainSeq">' +
      '<p:childTnLst><p:par>' +
      '<p:cTn id="3" fill="hold">' +
      '<p:stCondLst><p:cond delay="0"/></p:stCondLst>' +
      '<p:childTnLst><p:par>' +
      '<p:cTn id="4" fill="hold">' +
      '<p:stCondLst><p:cond delay="0"/></p:stCondLst>' +
      '<p:childTnLst><p:par>' +
      '<p:cTn id="5" dur="indefinite" fill="hold">' +
      '<p:stCondLst><p:cond delay="0"/></p:stCondLst>' +
      '<p:childTnLst>' +
      '<p:audio>' +
      `<p:cMediaNode vol="80000" mute="0" numSld="0" showWhenStopped="0">` +
      '<p:cTn id="6" fill="hold" display="0">' +
      '<p:stCondLst><p:cond delay="0"/></p:stCondLst>' +
      '</p:cTn>' +
      `<p:tgtEl><p:spTgt spid="${shapeId}"/></p:tgtEl>` +
      '</p:cMediaNode>' +
      '</p:audio>' +
      '</p:childTnLst></p:cTn>' +
      '</p:par></p:childTnLst></p:cTn>' +
      '</p:par></p:childTnLst></p:cTn>' +
      '</p:par></p:childTnLst></p:cTn>' +
      '</p:seq></p:childTnLst></p:cTn>' +
      '</p:par></p:tnLst>' +
      '<p:bldLst/>' +
      '</p:timing>'
    );
  }

  // ===== HELPER METHODS =====
}

module.exports = new ToolService();
