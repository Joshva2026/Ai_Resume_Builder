class AiProvider {
  /**
   * Generates a structured analysis (Common AI tasks)
   */
  async generateAnalysis(systemPrompt, userText, retryCount = 0) {
    throw new Error('Not implemented');
  }

  /**
   * Generates generic conversational responses (Personal AI tasks)
   */
  async generateChat(messages, systemInstruction, retryCount = 0) {
    throw new Error('Not implemented');
  }
}

module.exports = AiProvider;
