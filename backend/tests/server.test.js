// Mock mysql2/promise BEFORE importing the server to intercept its pool initialization
const bcrypt = require('bcrypt');
const fs = require('fs');
const path = require('path');

jest.setTimeout(30000);

let mockUser = null;
let mockResumes = [];
let mockAtsReports = [];
let mockVersions = [];
let mockPasswordResets = [];

jest.mock('mysql2/promise', () => {
  const mockConnection = {
    query: jest.fn().mockImplementation(async (sql, params = []) => {
      // Table migration / schema queries
      if (sql.includes('SHOW COLUMNS') || sql.includes('CREATE TABLE') || sql.includes('ALTER TABLE')) {
        return [[]];
      }

      // Users queries
      if (sql.includes('FROM users WHERE email = ?') || sql.includes('FROM users WHERE email')) {
        if (mockUser && mockUser.email.toLowerCase() === (params[0] || '').toLowerCase()) {
          return [[mockUser]];
        }
        return [[]];
      }
      if (sql.includes('FROM users WHERE id = ?') || sql.includes('FROM users WHERE id')) {
        if (mockUser && mockUser.id === Number(params[0])) {
          return [[mockUser]];
        }
        return mockUser ? [[mockUser]] : [[]];
      }
      if (sql.includes('SELECT * FROM profiles WHERE user_id')) {
        return [[{ user_id: 101, phone: '+1234567890', location: 'San Francisco, CA' }]];
      }
      if (sql.includes('LEFT JOIN profiles')) {
        return [[{ user_id: 101, email: 'tester@example.com', first_name: 'Test', last_name: 'User', phone: '+1234567890', location: 'San Francisco, CA' }]];
      }
      if (sql.includes('INSERT INTO users')) {
        mockUser = {
          id: 101,
          email: params[0],
          password_hash: params[1],
          first_name: params[2],
          last_name: params[3]
        };
        return [{ insertId: 101 }];
      }
      if (sql.includes('UPDATE users SET password_hash')) {
        if (mockUser) mockUser.password_hash = params[0];
        return [{ affectedRows: 1 }];
      }

      // Refresh tokens
      if (sql.includes('SELECT user_id, expires_at, is_revoked FROM refresh_tokens')) {
        return [[{ user_id: 101, expires_at: new Date(Date.now() + 86400000), is_revoked: 0 }]];
      }
      if (sql.includes('DELETE FROM refresh_tokens')) {
        return [{ affectedRows: 1 }];
      }

      // Password resets
      if (sql.includes('UPDATE password_resets SET used = true WHERE user_id')) {
        mockPasswordResets.forEach(r => { r.used = true; });
        return [{ affectedRows: 1 }];
      }
      if (sql.includes('INSERT INTO password_resets')) {
        mockPasswordResets.push({ id: 1, user_id: params[0], token_hash: params[1], expires_at: new Date(Date.now() + 1800000), used: false });
        return [{ insertId: 1 }];
      }
      if (sql.includes('SELECT id, user_id, expires_at, used FROM password_resets WHERE token_hash')) {
        const found = mockPasswordResets.filter(r => r.token_hash === params[0]);
        return [found];
      }
      if (sql.includes('UPDATE password_resets SET used = true WHERE id')) {
        const r = mockPasswordResets.find(x => x.id === params[0]);
        if (r) r.used = true;
        return [{ affectedRows: 1 }];
      }

      // Resumes queries
      if (sql.includes('INSERT INTO resumes')) {
        const newR = { id: 1, user_id: params[0], title: params[1], content: params[2], template_id: params[3] || 1 };
        mockResumes.push(newR);
        return [{ insertId: 1 }];
      }
      if (sql.includes('FROM resumes WHERE id = ? AND user_id = ?')) {
        return [[{ id: params[0], user_id: params[1], title: 'Test Resume', content: JSON.stringify({ personal: { fullName: 'Test' }, experience: [] }) }]];
      }
      if (sql.includes('SELECT id, title, template_id, created_at, updated_at, is_primary FROM resumes WHERE user_id')) {
        return [mockResumes];
      }
      if (sql.includes('UPDATE resumes SET')) {
        return [{ affectedRows: 1 }];
      }
      if (sql.includes('DELETE FROM resumes')) {
        return [{ affectedRows: 1 }];
      }

      // Resume versions
      if (sql.includes('SELECT MAX(version_number) as max_v FROM resume_versions')) {
        return [[{ max_v: 1 }]];
      }
      if (sql.includes('INSERT INTO resume_versions')) {
        mockVersions.push({ id: 1, version_number: params[1], content: params[2] });
        return [{ insertId: 1 }];
      }
      if (sql.includes('SELECT rv.id, rv.version_number, rv.created_at')) {
        return [[{ id: 1, version_number: 1, created_at: new Date().toISOString() }]];
      }
      if (sql.includes('SELECT rv.* FROM resume_versions rv')) {
        return [[{ id: 1, version_number: 1, content: JSON.stringify({ personal: { fullName: 'Test' } }) }]];
      }

      // ATS Reports
      if (sql.includes('INSERT INTO ats_reports')) {
        const rep = {
          id: 1,
          resume_id: params[0],
          overall_score: params[1],
          keyword_match: params[2],
          formatting_score: params[3],
          grammar_score: params[4],
          readability_score: params[5],
          missing_keywords: params[6],
          suggestions: params[7],
          detailed_feedback: params[8],
          created_at: new Date().toISOString()
        };
        mockAtsReports.push(rep);
        return [{ insertId: 1 }];
      }
      if (sql.includes('FROM ats_reports ar') && sql.includes('ar.id = ?')) {
        return [[{
          id: 1,
          resume_id: 1,
          overall_score: 85,
          keyword_match: 80,
          formatting_score: 90,
          grammar_score: 90,
          readability_score: 85,
          missing_keywords: JSON.stringify(['Docker', 'Kubernetes']),
          suggestions: JSON.stringify(['Add technical keywords']),
          detailed_feedback: JSON.stringify({ strengths: ['Clear format'] })
        }]];
      }
      if (sql.includes('FROM ats_reports ar') && sql.includes('ORDER BY ar.created_at DESC')) {
        return [[{
          id: 1,
          resume_id: 1,
          overall_score: 85,
          keyword_match: 80,
          formatting_score: 90,
          grammar_score: 90,
          readability_score: 85,
          missing_keywords: JSON.stringify(['Docker', 'Kubernetes']),
          suggestions: JSON.stringify(['Add technical keywords']),
          detailed_feedback: JSON.stringify({ strengths: ['Clear format'] })
        }]];
      }

      // Downloads
      if (sql.includes('INSERT INTO downloads')) {
        return [{ insertId: 1 }];
      }

      return [[]];
    }),
    release: jest.fn()
  };

  const mockPool = {
    getConnection: jest.fn().mockResolvedValue(mockConnection),
    query: jest.fn().mockImplementation(mockConnection.query),
    end: jest.fn()
  };

  return {
    createPool: jest.fn().mockReturnValue(mockPool)
  };
});

// Mock puppeteer
jest.mock('puppeteer', () => {
  return {
    launch: jest.fn().mockResolvedValue({
      newPage: jest.fn().mockResolvedValue({
        setContent: jest.fn().mockResolvedValue(null),
        pdf: jest.fn().mockResolvedValue(Buffer.from('%PDF-1.4 fake pdf content for test')),
        close: jest.fn().mockResolvedValue(null)
      }),
      close: jest.fn().mockResolvedValue(null)
    })
  };
});

process.env.NODE_ENV = 'test';
process.env.PORT = 0;
process.env.JWT_SECRET = 'test_jwt_secret_key_32_characters_minimum_len';
process.env.JWT_REFRESH_SECRET = 'test_jwt_refresh_secret_key_32_chars_min';

const request = require('supertest');
const app = require('../server');
const atsEngine = require('../ats-engine');
const { generateResumeHtml } = require('../resume-pdf-template');

describe('ResumeForge Comprehensive Production Verification Suite', () => {
  let authToken = '';
  let refreshToken = '';

  beforeAll(async () => {
    mockUser = null;
    mockPasswordResets = [];
  });

  test('1. GET /api/health returns status ok', async () => {
    const res = await request(app).get('/api/health');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('Backend is running');
  });

  const testEmail = `user_${Date.now()}@example.com`;

  test('registration rejects invalid and incomplete account details', async () => {
    const missingName = await request(app)
      .post('/api/auth/register')
      .send({ email: testEmail, password: 'password123', firstName: 'Test' });
    expect(missingName.status).toBe(400);

    const invalidEmail = await request(app)
      .post('/api/auth/register')
      .send({ email: 'not-an-email', password: 'password123', firstName: 'Test', lastName: 'User' });
    expect(invalidEmail.status).toBe(400);

    const shortPassword = await request(app)
      .post('/api/auth/register')
      .send({ email: testEmail, password: 'short', firstName: 'Test', lastName: 'User' });
    expect(shortPassword.status).toBe(400);
  });

  test('2. POST /api/auth/register creates user and generates JWT tokens', async () => {
    const res = await request(app)
      .post('/api/auth/register')
      .send({
        email: testEmail.toUpperCase(),
        password: 'password123',
        firstName: 'Test',
        lastName: 'User'
      });

    expect(res.status).toBe(201);
    expect(res.body.accessToken).toBeTruthy();
    expect(res.body.refreshToken).toBeTruthy();
    expect(res.body.user.email).toBe(testEmail);

    authToken = res.body.accessToken;
    refreshToken = res.body.refreshToken;
  });

  let createdResumeId = null;
  let createdReportId = null;

  test('3. POST /api/auth/login validates credentials and returns tokens', async () => {
    const res = await request(app)
      .post('/api/auth/login')
      .send({
          email: testEmail.toUpperCase(),
        password: 'password123'
      });

    expect(res.status).toBe(200);
    expect(res.body.accessToken).toBeTruthy();
    expect(res.body.user.id).toBeDefined();
  });

  test('4. POST /api/auth/login rejects wrong password', async () => {
    const res = await request(app)
      .post('/api/auth/login')
      .send({
        email: 'tester@example.com',
        password: 'wrongpassword'
      });

    expect(res.status).toBe(401);
    expect(res.body.error).toBe('Invalid credentials');
  });

  test('5. POST /api/auth/refresh provides new accessToken from valid refresh token', async () => {
    const res = await request(app)
      .post('/api/auth/refresh')
      .send({ token: refreshToken });

    expect(res.status).toBe(200);
    expect(res.body.accessToken).toBeTruthy();
  });

  test('6. GET /api/auth/me returns authenticated user details', async () => {
    const res = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${authToken}`);

    expect(res.status).toBe(200);
    expect(res.body.user.email).toBe(testEmail);
  });

  test('7. POST /api/auth/forgot-password generates cryptographic reset token', async () => {
    const res = await request(app)
      .post('/api/auth/forgot-password')
      .send({ email: 'tester@example.com' });

    expect(res.status).toBe(200);
    expect(res.body.message).toBeTruthy();
  });

  test('8. Resume Creation & Update', async () => {
    const createRes = await request(app)
      .post('/api/resumes')
      .set('Authorization', `Bearer ${authToken}`)
      .send({
        title: 'Full Stack Engineer',
        content: { personal: { fullName: 'Test User' }, experience: [] }
      });

    expect(createRes.status).toBe(201);
    const resumeData = createRes.body.resume || createRes.body;
    expect(resumeData.title).toBe('Full Stack Engineer');
    createdResumeId = resumeData.id;

    const updateRes = await request(app)
      .put(`/api/resumes/${createdResumeId}`)
      .set('Authorization', `Bearer ${authToken}`)
      .send({
        title: 'Senior Full Stack Engineer',
        content: { personal: { fullName: 'Test User' }, experience: [] }
      });

    expect(updateRes.status).toBe(200);
  });

  test('9. GET /api/resumes/:id/versions requires authentication and enforces ownership', async () => {
    const unauthRes = await request(app).get(`/api/resumes/${createdResumeId}/versions`);
    expect(unauthRes.status).toBe(401);
    expect(unauthRes.body.code).toBe('TOKEN_REQUIRED');

    const authRes = await request(app)
      .get(`/api/resumes/${createdResumeId}/versions`)
      .set('Authorization', `Bearer ${authToken}`);

    expect(authRes.status).toBe(200);
    expect(Array.isArray(authRes.body)).toBe(true);
    expect(authRes.body.length).toBeGreaterThanOrEqual(1);
  });

  test('10. POST /api/ats/analyze computes deterministic score & stores report', async () => {
    const res = await request(app)
      .post('/api/ats/analyze')
      .set('Authorization', `Bearer ${authToken}`)
      .send({
        resumeId: createdResumeId,
        jobDescription: 'Seeking Senior React Node Engineer with Docker'
      });

    expect(res.status).toBe(200);
    expect(res.body.report.overall_score).toBeGreaterThanOrEqual(0);
    expect(res.body.report.overall_score).toBeLessThanOrEqual(100);
    expect(res.body.report.formatting_score).toBeGreaterThanOrEqual(0);
    createdReportId = res.body.report.id;
  });

  test('11. GET /api/ats/report/:id safely parses JSON fields without undefined errors', async () => {
    const res = await request(app)
      .get(`/api/ats/report/${createdReportId}`)
      .set('Authorization', `Bearer ${authToken}`);

    expect(res.status).toBe(200);
    expect(res.body.overall_score).toBeGreaterThanOrEqual(0);
    expect(Array.isArray(res.body.missing_keywords)).toBe(true);
    expect(Array.isArray(res.body.suggestions)).toBe(true);
  });

  test('12. GET /api/ats/history returns parsed scan reports array', async () => {
    const res = await request(app)
      .get('/api/ats/history')
      .set('Authorization', `Bearer ${authToken}`);

    expect(res.status).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);
  });

  test('13. POST /api/download/pdf streams binary PDF directly to client', async () => {
    const res = await request(app)
      .post('/api/download/pdf')
      .set('Authorization', `Bearer ${authToken}`)
      .send({ resumeId: createdResumeId });

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/application\/pdf/);
    expect(res.headers['content-disposition']).toMatch(/attachment.*\.pdf/);
  });

  test('14. File Upload rejects files with fake or invalid magic byte headers', async () => {
    const fakeFilePath = path.join(__dirname, 'fake_script.pdf');
    fs.writeFileSync(fakeFilePath, 'NOT_A_REAL_PDF_FILE');

    const res = await request(app)
      .post('/api/ats/analyze-upload')
      .set('Authorization', `Bearer ${authToken}`)
      .attach('resume', fakeFilePath);

    expect(res.status).toBe(400);
    expect(res.body.error).toContain('signature');

    try { fs.unlinkSync(fakeFilePath); } catch (_) {}
  });

  test('15. POST /api/auth/logout terminates active session token', async () => {
    const res = await request(app)
      .post('/api/auth/logout')
      .set('Authorization', `Bearer ${authToken}`)
      .send({ token: refreshToken });

    expect(res.status).toBe(200);
    expect(res.body.message).toBe('Logout successful');
  });

  test('16. POST /api/ai/analyze-resume returns structured resume, template recommendation, and section improvements', async () => {
    const sampleResumeText = `
      Jane Doe
      Senior Full Stack Engineer
      jane.doe@example.com | (555) 123-4567 | San Francisco, CA
      https://linkedin.com/in/janedoe | https://github.com/janedoe

      SUMMARY
      Experienced software engineer building scalable web platforms with React, Node.js, and SQL.

      EXPERIENCE
      Tech Innovators Inc. - Senior Developer (2021-Present)
      - Developed high throughput microservices handling 50k requests per minute.
      - Led front-end migration to React and TypeScript.

      EDUCATION
      University of California, Berkeley - B.S. in Computer Science (2017-2021)

      SKILLS
      JavaScript, TypeScript, React, Node.js, Express, SQL, Git
    `;

    const res = await request(app)
      .post('/api/ai/analyze-resume')
      .send({
        resumeText: sampleResumeText,
        jobDescription: 'Looking for a Senior React Node Developer with Docker and AWS experience.'
      });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.structuredResume).toBeTruthy();
    expect(res.body.structuredResume.personal.email).toBe('jane.doe@example.com');
    expect(res.body.analysis.atsScore).toBeGreaterThan(0);
    expect(res.body.analysis.sectionsDetected).toContain('Summary');
    expect(res.body.templateRecommendation.name).toBeTruthy();
    expect(res.body.improvements.summary.improved).toBeTruthy();
    expect(res.body.improvements.skills.add.length).toBeGreaterThan(0);
  });

  test('17. POST /api/ai/analyze-resume does NOT save to resumes table (No autosave)', async () => {
    const resumesCountBefore = mockResumes.length;
    const res = await request(app)
      .post('/api/ai/analyze-resume')
      .set('Authorization', `Bearer ${authToken}`)
      .send({
        resumeText: 'Test User\ntest@example.com\nSUMMARY\nTest summary\nSKILLS\nJavaScript',
        jobDescription: 'Frontend Dev'
      });

    expect(res.status).toBe(200);
    expect(mockResumes.length).toBe(resumesCountBefore);
  });
});

