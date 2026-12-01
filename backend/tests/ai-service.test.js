jest.mock('@google/genai', () => ({
  GoogleGenAI: jest.fn().mockImplementation(() => ({
    models: {
      generateContent: jest.fn().mockResolvedValue({
        text: 'Gemini connection successful',
      }),
    },
  })),
}));

const { GoogleGenAI } = require('@google/genai');
const aiService = require('../ai-service');

describe('Gemini AI service initialization', () => {
  const originalApiKey = process.env.GEMINI_API_KEY;

  afterEach(() => {
    if (originalApiKey === undefined) {
      delete process.env.GEMINI_API_KEY;
    } else {
      process.env.GEMINI_API_KEY = originalApiKey;
    }
    jest.clearAllMocks();
  });

  test('initializes the Gemini client and sends a connection test when an API key exists', async () => {
    process.env.GEMINI_API_KEY = 'test-gemini-api-key';

    await expect(aiService.testConnection()).resolves.toBe('Gemini connection successful');

    expect(GoogleGenAI).toHaveBeenCalledWith({ apiKey: 'test-gemini-api-key' });
    expect(GoogleGenAI.mock.results[0].value.models.generateContent).toHaveBeenCalledWith({
      model: expect.any(String),
      contents: 'Reply with exactly: Gemini connection successful',
    });
  });

  test('reports missing configuration when the API key is absent', async () => {
    delete process.env.GEMINI_API_KEY;

    await expect(aiService.testConnection()).rejects.toThrow('AI service is not configured.');
    expect(GoogleGenAI).not.toHaveBeenCalled();
  });

  test('fails over when Gemini retires a model in the chain', async () => {
    process.env.GEMINI_API_KEY = 'test-gemini-api-key';
    const retiredModelError = new Error(JSON.stringify({
      error: {
        code: 404,
        message: 'This model models/gemini-3.5-flash-lite is no longer available to new users.',
        status: 'NOT_FOUND',
      },
    }));
    retiredModelError.code = 404;
    const generateContent = jest.fn()
      .mockRejectedValueOnce(retiredModelError)
      .mockResolvedValueOnce({ text: 'Gemini connection successful' });
    GoogleGenAI.mockImplementationOnce(() => ({
      models: { generateContent },
    }));

    await expect(aiService.testConnection()).resolves.toBe('Gemini connection successful');

    expect(generateContent).toHaveBeenCalledTimes(2);
  });

  test('logs the client initialization failure without exposing the API key', async () => {
    const apiKey = 'sensitive-test-gemini-key';
    process.env.GEMINI_API_KEY = apiKey;
    GoogleGenAI.mockImplementationOnce(() => {
      throw new Error(`Invalid key: ${apiKey}`);
    });
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});

    await expect(aiService.testConnection()).rejects.toThrow('AI service is not configured.');

    expect(consoleError).toHaveBeenCalledWith('[AI SERVICE] Failed to initialize GoogleGenAI client:', {
      name: 'Error',
      message: 'Invalid key: [REDACTED]',
    });
    expect(JSON.stringify(consoleError.mock.calls)).not.toContain(apiKey);
    consoleError.mockRestore();
  });
});
