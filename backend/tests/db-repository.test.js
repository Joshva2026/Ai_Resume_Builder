jest.mock('../supabase-client', () => ({
  from: jest.fn(),
}));

const supabase = require('../supabase-client');
const DbRepository = require('../db-repository');

describe('DbRepository local development mode', () => {
  const originalNodeEnv = process.env.NODE_ENV;

  afterEach(() => {
    process.env.NODE_ENV = originalNodeEnv;
  });

  test('uses the configured local database for account lookups and health checks', async () => {
    process.env.NODE_ENV = 'development';
    const user = { id: 7, email: 'dev@example.com' };
    const pool = {
      query: jest.fn()
        .mockResolvedValueOnce([[user]])
        .mockResolvedValueOnce([[]]),
    };
    const repository = new DbRepository(pool);

    await expect(repository.getUserByEmail(user.email)).resolves.toEqual(user);
    await expect(repository.checkHealth()).resolves.toBe(true);

    expect(pool.query).toHaveBeenNthCalledWith(1, 'SELECT * FROM users WHERE email = ?', [user.email]);
    expect(pool.query).toHaveBeenNthCalledWith(2, 'SELECT 1');
  });

  test('looks up production accounts case-insensitively without treating email wildcards as patterns', async () => {
    process.env.NODE_ENV = 'production';
    const user = { id: 8, email: 'dev_name@example.com' };
    const query = {
      select: jest.fn(),
      ilike: jest.fn().mockResolvedValue({ data: [user], error: null }),
    };
    query.select.mockReturnValue(query);
    supabase.from.mockReturnValue(query);
    const repository = new DbRepository({});

    await expect(repository.getUserByEmail('DEV_NAME@example.com')).resolves.toEqual(user);

    expect(supabase.from).toHaveBeenCalledWith('users');
    expect(query.ilike).toHaveBeenCalledWith('email', 'DEV\\_NAME@example.com');
  });
});
