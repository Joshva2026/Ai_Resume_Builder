function isDatabaseUnavailable(error) {
  const details = [error?.code, error?.message, error?.details]
    .filter(Boolean)
    .join(' ');

  return /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|fetch failed/i.test(details);
}

module.exports = { isDatabaseUnavailable };
