const AiProvider = require('./AiProvider');
const { OpenAI } = require('openai');

class OpenAIProvider extends AiProvider {
  constructor() {
    super();
    this.initClient();
  }

  initClient() {
    this.apiKey = process.env.NVIDIA_API_KEY || process.env.OPENAI_API_KEY;
    this.baseURL = process.env.NVIDIA_BASE_URL || process.env.OPENAI_BASE_URL || 'https://integrate.api.nvidia.com/v1';
    this.model = process.env.NVIDIA_MODEL || process.env.OPENAI_MODEL || 'openai/gpt-oss-20b';
    this.timeoutMs = parseInt(process.env.NVIDIA_TIMEOUT_MS || process.env.OPENAI_TIMEOUT_MS) || 60000;

    if (this.apiKey) {
      this.client = new OpenAI({
        apiKey: this.apiKey,
        baseURL: this.baseURL,
        timeout: this.timeoutMs
      });
    } else {
      this.client = null;
    }
  }

  isConfigured() {
    this.initClient();
    return Boolean(this.client && this.apiKey);
  }

  async generateAnalysis(systemPrompt, userText, retryCount = 0) {
    this.initClient();
    if (!this.client) {
      throw new Error('NVIDIA / OpenAI API key is not configured');
    }

    try {
      const response = await this.client.chat.completions.create({
        model: this.model,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userText }
        ],
        response_format: { type: 'json_object' }
      });

      return JSON.parse(response.choices[0].message.content);
    } catch (error) {
      return this.handleError(error, 'generateAnalysis', systemPrompt, userText, retryCount);
    }
  }

  async handleError(error, method, systemPrompt, userText, retryCount) {
    const isRateLimit = error.status === 429;
    const isTimeout = error.code === 'ETIMEDOUT' || error.type === 'request_timeout' || error.status === 408 || error.status === 504;

    if ((isRateLimit || isTimeout || error.status >= 500) && retryCount < 2) {
      const backoffMs = Math.pow(2, retryCount) * 1000 + Math.random() * 1000;
      console.warn(`[OpenAIProvider/NVIDIA] ${error.status || 'Timeout'} error. Retrying in ${Math.round(backoffMs)}ms... (Attempt ${retryCount + 1}/2)`);
      
      await new Promise(resolve => setTimeout(resolve, backoffMs));
      return this[method](systemPrompt, userText, retryCount + 1);
    }

    console.error(`[OpenAIProvider/NVIDIA] Fatal Error in ${method}:`, error.message);
    if (isRateLimit) {
      throw new Error('The AI service is currently overwhelmed (Rate Limit). Please try again in a few moments.');
    }
    if (isTimeout) {
      throw new Error('The AI service timed out while processing your request. Please try again.');
    }
    if (error.status === 401 || error.status === 403) {
      throw new Error('AI Service Authentication failed. Please check backend configuration.');
    }
    throw new Error('AI Service is currently unavailable. Please try again later.');
  }
}

module.exports = new OpenAIProvider();
