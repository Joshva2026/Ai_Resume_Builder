const { isDatabaseUnavailable } = require('../database-errors');

describe('isDatabaseUnavailable', () => {
  test.each([
    [{ code: 'ENOTFOUND' }, true],
    [{ message: 'TypeError: fetch failed', details: 'getaddrinfo ENOTFOUND db.example' }, true],
    [{ code: '23505', message: 'duplicate key value violates unique constraint' }, false],
    [{ message: 'Invalid email address' }, false],
  ])('classifies database error %j as unavailable: %s', (error, expected) => {
    expect(isDatabaseUnavailable(error)).toBe(expected);
  });
});
