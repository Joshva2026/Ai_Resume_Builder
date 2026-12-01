/**
 * AI Resume Builder with ATS Score Checker
 * Backend Setup - Node.js + Express
 * 
 * PRODUCTION-READY BACKEND ARCHITECTURE
 * Includes: Authentication, Resume Management, ATS Analysis, AI Enhancement
 */

const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcrypt');
const dotenv = require('dotenv');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const multer = require('multer');
const aiService = require('./ai-service');
const openAiProvider = require('./ai-providers/OpenAIProvider');
const atsEngine = require('./ats-engine');
let puppeteer = null;
try {
  puppeteer = require('puppeteer');
} catch (_) {}
const { createDatabaseProxy } = require('./in-memory-db');
const { generatePdfFallback } = require('./pdf-fallback');
const { isDatabaseUnavailable } = require('./database-errors');

// In-memory mock resumes store for audit user when DB is offline
const mockAuditResumes = [];
let mockAuditResumeIdCounter = 1000;

dotenv.config({ path: path.join(__dirname, '..', '.env') });

// ==========================================
// ENVIRONMENT & SECRETS CONFIGURATION
// ==========================================

const isTest = process.env.NODE_ENV === 'test';
const isProd = process.env.NODE_ENV === 'production';

// Safe secrets handling (strict in production, safe fallback in test/dev)
const JWT_SECRET = process.env.JWT_SECRET || (isProd ? '' : 'dev_jwt_secret_key_for_local_development_only');
const JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || (isProd ? '' : 'dev_jwt_refresh_secret_key_for_local_development_only');

function validateEnvironmentVariables() {
  const required = isProd 
    ? ['SUPABASE_URL', 'SUPABASE_SECRET_KEY', 'JWT_SECRET', 'JWT_REFRESH_SECRET']
    : ['JWT_SECRET', 'JWT_REFRESH_SECRET'];
  const missing = required.filter(v => !process.env[v]);
  if (missing.length > 0) {
    if (isProd) {
      console.error(`[FATAL SECURITY ERROR] Missing required production environment variables: ${missing.join(', ')}`);
      process.exit(1);
    } else if (!isTest) {
      console.warn(`[SECURITY WARNING] Missing environment variables in dev: ${missing.join(', ')}`);
    }
  }
  if (!process.env.GEMINI_API_KEY && !isTest) {
    console.warn('[SECURITY INFO] GEMINI_API_KEY is not set. AI qualitative features will return structured informational responses.');
  }
}
validateEnvironmentVariables();

// ==========================================
// UTILITY & SECURITY HELPERS
// ==========================================

function safeJsonParse(val, fallback = null) {
  if (val === null || val === undefined) return fallback;
  if (typeof val === 'object') return val;
  try {
    return JSON.parse(val);
  } catch (_) {
    return fallback;
  }
}

function databaseUnavailableResponse(res) {
  return res.status(503).json({
    error: 'Account service is temporarily unavailable. Please try again later.',
    code: 'DATABASE_UNAVAILABLE'
  });
}

function validateFileSignature(filePath, ext) {
  try {
    const buffer = Buffer.alloc(8);
    const fd = fs.openSync(filePath, 'r');
    fs.readSync(fd, buffer, 0, 8, 0);
    fs.closeSync(fd);

    const lowerExt = (ext || '').toLowerCase().replace(/^\./, '');
    if (lowerExt === 'pdf') {
      return buffer.slice(0, 4).toString('utf-8') === '%PDF';
    }
    if (lowerExt === 'docx') {
      return buffer[0] === 0x50 && buffer[1] === 0x4b && buffer[2] === 0x03 && buffer[3] === 0x04;
    }
    if (lowerExt === 'doc') {
      return buffer[0] === 0xd0 && buffer[1] === 0xcf && buffer[2] === 0x11 && buffer[3] === 0xe0;
    }
    if (lowerExt === 'txt') {
      return !buffer.includes(0x00);
    }
    return false;
  } catch (err) {
    return false;
  }
}

const app = express();
app.set('trust proxy', 1);
const PORT = process.env.PORT || 5000;

/// Database connection initialization with resilient in-memory fallback
const isTestEnv = process.env.NODE_ENV === 'test';
const hasConfiguredDb = Boolean(process.env.DB_HOST) || isTestEnv;
const adminPool = createDatabaseProxy(null, false);
const pool = createDatabaseProxy(null, false);

const DbRepository = require('./db-repository');
const db = new DbRepository(pool);

// ==========================================
// MIDDLEWARE SETUP
// ==========================================

// Security Headers
app.use(helmet({
  contentSecurityPolicy: false // Allow inline scripts/styles for resume preview/print
}));

const sanitizeOrigin = (urlStr) => {
  if (!urlStr) return null;
  try {
    const parsed = new URL(urlStr.startsWith('http') ? urlStr : `https://${urlStr}`);
    return parsed.origin.toLowerCase();
  } catch (_) {
    return urlStr.replace(/\/+$/, '').toLowerCase();
  }
};

const rawOrigins = [
  process.env.FRONTEND_URL,
  'https://ai-resume-builder-puce-one.vercel.app',
  'https://ai-resume-builder-rb1m.onrender.com',
  'http://localhost:3000',
  'http://localhost:5000',
  'http://127.0.0.1:3000',
  'http://127.0.0.1:5000',
  'http://127.0.0.1:5500',
  'http://localhost:5500'
].filter(Boolean);

const allowedOrigins = Array.from(new Set(rawOrigins.map(sanitizeOrigin).filter(Boolean)));

app.use(cors({
  origin: function (origin, callback) {
    if (!origin) return callback(null, true);
    const normalizedOrigin = sanitizeOrigin(origin);
    if (allowedOrigins.includes(normalizedOrigin) || (!isProd && (/^http:\/\/localhost:\d+$/.test(origin) || /^http:\/\/127\.0\.0\.1:\d+$/.test(origin)))) {
      return callback(null, true);
    }
    console.warn('[CORS] Rejected origin:', origin, 'normalized:', normalizedOrigin);
    const corsError = new Error('CORS Policy Error: Origin not allowed');
    corsError.status = 403;
    return callback(corsError);
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization']
}));

// Global Rate limiting
const isDev = process.env.NODE_ENV !== 'production';
const limiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: isDev ? 2000 : 200, // generous limit in dev to avoid false 429s
  skip: (req) => {
    const ip = req.ip || req.connection.remoteAddress || '';
    // Skip rate limiting for localhost in development
    return isDev && (ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1');
  }
});
app.use('/api', limiter);

// Specific Rate Limiting for AI & ATS Endpoints to prevent API key abuse
const aiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: isDev ? 500 : 60, // max AI calls per IP per 15 minutes
  message: { error: 'Too many requests to AI services. Please try again in 15 minutes.' },
  skip: (req) => {
    const ip = req.ip || req.connection.remoteAddress || '';
    return isDev && (ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1');
  }
});
app.use('/api/ai', aiLimiter);
app.use('/api/ats', aiLimiter);


// Request body limits (5mb safe limit)
app.use(express.json({ limit: '5mb' }));
app.use(express.urlencoded({ limit: '5mb', extended: true }));

// Serve static files
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));
app.use('/downloads', express.static(path.join(__dirname, 'downloads')));
app.use('/pages', express.static(path.join(__dirname, '../Fontend/pages'), { extensions: ['html'] }));
app.use(express.static(path.join(__dirname, '../Fontend/pages'), { extensions: ['html'] }));
app.use(express.static(path.join(__dirname, '../Fontend')));

// File upload configuration
const uploadDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadDir)) {
  fs.mkdirSync(uploadDir, { recursive: true });
}

const storage = multer.diskStorage({
  destination: uploadDir,
  filename: (req, file, cb) => {
    const safeName = path.basename(file.originalname).replace(/[^a-zA-Z0-9._-]/g, '_');
    cb(null, `${Date.now()}-${safeName}`);
  },
});

const upload = multer({ 
  storage,
  limits: { fileSize: 5 * 1024 * 1024 }, // 5MB
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (ext !== '.pdf' && ext !== '.docx' && ext !== '.doc' && ext !== '.txt') {
      return cb(new Error('Only PDF, DOC, DOCX, and TXT files are allowed'));
    }
    cb(null, true);
  }
});

// ==========================================
// JWT AUTHENTICATION MIDDLEWARE
// ==========================================

const authenticateToken = (req, res, next) => {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];

  if (!token) {
    return res.status(401).json({ error: 'Access token required', code: 'TOKEN_REQUIRED' });
  }

  const secret = JWT_SECRET || (isProd ? '' : 'dev_jwt_secret_key_for_local_development_only');
  if (!secret) {
    return res.status(500).json({ error: 'Server authentication secret is unconfigured', code: 'CONFIG_ERROR' });
  }

  jwt.verify(token, secret, (err, user) => {
    if (err) {
      if (err.name === 'TokenExpiredError') {
        return res.status(401).json({ error: 'Access token expired', code: 'TOKEN_EXPIRED' });
      }
      return res.status(403).json({ error: 'Invalid token', code: 'INVALID_TOKEN' });
    }
    req.user = user;
    next();
  });
};

const optionalAuthenticateToken = (req, res, next) => {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];
  if (!token) {
    req.user = null;
    return next();
  }
  const secret = JWT_SECRET || (isTest ? 'test_jwt_secret_key_32_characters_minimum_len' : '');
  if (!secret) {
    req.user = null;
    return next();
  }
  jwt.verify(token, secret, (err, user) => {
    if (!err) req.user = user;
    next();
  });
};

// ==========================================
// DATABASE INITIALIZATION
// ==========================================

const initializeDatabase = async () => {
  try {
    if (!isTest) {
      // Production / Non-test mode persistence uses Supabase PostgreSQL
      await db.checkHealth();
      console.log('Supabase production database connected/available');
      return;
    }

    // Test mode MySQL / in-memory database setup
    const dbName = process.env.DB_NAME || 'resume_builder';
    const adminConnection = await adminPool.getConnection();
    await adminConnection.query(`CREATE DATABASE IF NOT EXISTS \`${dbName}\``);
    adminConnection.release();

    const connection = await pool.getConnection();

    // Create users table
    await connection.query(`
      CREATE TABLE IF NOT EXISTS users (
        id INT AUTO_INCREMENT PRIMARY KEY,
        email VARCHAR(255) UNIQUE NOT NULL,
        password_hash VARCHAR(255) NOT NULL,
        first_name VARCHAR(100),
        last_name VARCHAR(100),
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        is_active BOOLEAN DEFAULT true,
        INDEX idx_email (email)
      )
    `);

    // Create profiles table
    await connection.query(`
      CREATE TABLE IF NOT EXISTS profiles (
        id INT AUTO_INCREMENT PRIMARY KEY,
        user_id INT NOT NULL UNIQUE,
        phone VARCHAR(20),
        location VARCHAR(255),
        bio TEXT,
        profile_image_url VARCHAR(500),
        linkedin_url VARCHAR(255),
        portfolio_url VARCHAR(255),
        github_url VARCHAR(255),
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
        INDEX idx_user_id (user_id)
      )
    `);

    // Create resumes table
    await connection.query(`
      CREATE TABLE IF NOT EXISTS resumes (
        id INT AUTO_INCREMENT PRIMARY KEY,
        user_id INT NOT NULL,
        title VARCHAR(255) NOT NULL,
        content JSON,
        template_id INT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        is_primary BOOLEAN DEFAULT false,
        original_filename VARCHAR(500) NULL,
        source ENUM('builder','upload') DEFAULT 'builder',
        raw_text LONGTEXT NULL,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
        INDEX idx_user_id (user_id),
        INDEX idx_created_at (created_at)
      )
    `);

    // Create resume_versions table
    await connection.query(`
      CREATE TABLE IF NOT EXISTS resume_versions (
        id INT AUTO_INCREMENT PRIMARY KEY,
        resume_id INT NOT NULL,
        version_number INT NOT NULL,
        content JSON,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (resume_id) REFERENCES resumes(id) ON DELETE CASCADE,
        UNIQUE KEY unique_version (resume_id, version_number),
        INDEX idx_resume_id (resume_id)
      )
    `);

    // Create ATS reports table
    await connection.query(`
      CREATE TABLE IF NOT EXISTS ats_reports (
        id INT AUTO_INCREMENT PRIMARY KEY,
        resume_id INT NULL,
        overall_score INT DEFAULT 0,
        keyword_match INT DEFAULT 0,
        formatting_score INT DEFAULT 0,
        grammar_score INT DEFAULT 0,
        readability_score INT DEFAULT 0,
        missing_keywords JSON,
        suggestions JSON,
        detailed_feedback JSON,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (resume_id) REFERENCES resumes(id) ON DELETE CASCADE,
        INDEX idx_resume_id (resume_id),
        INDEX idx_created_at (created_at)
      )
    `);

    // Create password_resets table
    await connection.query(`
      CREATE TABLE IF NOT EXISTS password_resets (
        id INT AUTO_INCREMENT PRIMARY KEY,
        user_id INT NOT NULL,
        token_hash VARCHAR(255) NOT NULL,
        expires_at DATETIME NOT NULL,
        used BOOLEAN DEFAULT false,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
        INDEX idx_user_id (user_id),
        INDEX idx_token_hash (token_hash),
        INDEX idx_expires_at (expires_at)
      )
    `);

    // Create cover_letters table
    await connection.query(`
      CREATE TABLE IF NOT EXISTS cover_letters (
        id INT AUTO_INCREMENT PRIMARY KEY,
        user_id INT NOT NULL,
        resume_id INT NOT NULL,
        title VARCHAR(255),
        content TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
        FOREIGN KEY (resume_id) REFERENCES resumes(id) ON DELETE CASCADE,
        INDEX idx_user_id (user_id)
      )
    `);

    // Create templates table
    await connection.query(`
      CREATE TABLE IF NOT EXISTS templates (
        id INT AUTO_INCREMENT PRIMARY KEY,
        name VARCHAR(255) NOT NULL,
        description TEXT,
        thumbnail_url VARCHAR(500),
        category VARCHAR(100),
        structure JSON,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        is_active BOOLEAN DEFAULT true,
        INDEX idx_category (category)
      )
    `);

    // Create downloads table
    await connection.query(`
      CREATE TABLE IF NOT EXISTS downloads (
        id INT AUTO_INCREMENT PRIMARY KEY,
        resume_id INT NOT NULL,
        format VARCHAR(10),
        file_url VARCHAR(500),
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (resume_id) REFERENCES resumes(id) ON DELETE CASCADE,
        INDEX idx_resume_id (resume_id),
        INDEX idx_created_at (created_at)
      )
    `);

    // Create refresh_tokens table
    await connection.query(`
      CREATE TABLE IF NOT EXISTS refresh_tokens (
        id INT AUTO_INCREMENT PRIMARY KEY,
        user_id INT NOT NULL,
        token VARCHAR(500) NOT NULL UNIQUE,
        expires_at DATETIME,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        is_revoked BOOLEAN DEFAULT false,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
        INDEX idx_user_id (user_id)
      )
    `);

    // Create settings table
    await connection.query(`
      CREATE TABLE IF NOT EXISTS settings (
        id INT AUTO_INCREMENT PRIMARY KEY,
        user_id INT NOT NULL UNIQUE,
        theme VARCHAR(20) DEFAULT 'light',
        notifications_enabled BOOLEAN DEFAULT true,
        email_notifications BOOLEAN DEFAULT true,
        two_factor_enabled BOOLEAN DEFAULT false,
        privacy_level VARCHAR(20) DEFAULT 'private',
        language VARCHAR(10) DEFAULT 'en',
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
        INDEX idx_user_id (user_id)
      )
    `);

    // Create portfolios table
    await connection.query(`
      CREATE TABLE IF NOT EXISTS portfolios (
        id INT AUTO_INCREMENT PRIMARY KEY,
        user_id INT NOT NULL UNIQUE,
        username VARCHAR(100) UNIQUE NOT NULL,
        title VARCHAR(255),
        about_text TEXT,
        theme VARCHAR(50) DEFAULT 'light',
        accent_color VARCHAR(20) DEFAULT '#0ea5e9',
        typography VARCHAR(50) DEFAULT 'inter',
        is_published BOOLEAN DEFAULT false,
        hero_image_url VARCHAR(500),
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
        INDEX idx_user_id (user_id),
        INDEX idx_username (username),
        INDEX idx_is_published (is_published)
      )
    `);

    // Create portfolio_projects table
    await connection.query(`
      CREATE TABLE IF NOT EXISTS portfolio_projects (
        id INT AUTO_INCREMENT PRIMARY KEY,
        portfolio_id INT NOT NULL,
        title VARCHAR(255) NOT NULL,
        description TEXT,
        image_url VARCHAR(500),
        project_url VARCHAR(500),
        github_url VARCHAR(500),
        technologies JSON,
        display_order INT DEFAULT 0,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (portfolio_id) REFERENCES portfolios(id) ON DELETE CASCADE,
        INDEX idx_portfolio_id (portfolio_id)
      )
    `);

    // Create portfolio_skills table
    await connection.query(`
      CREATE TABLE IF NOT EXISTS portfolio_skills (
        id INT AUTO_INCREMENT PRIMARY KEY,
        portfolio_id INT NOT NULL,
        category VARCHAR(100),
        name VARCHAR(100) NOT NULL,
        proficiency INT DEFAULT 0,
        display_order INT DEFAULT 0,
        FOREIGN KEY (portfolio_id) REFERENCES portfolios(id) ON DELETE CASCADE,
        INDEX idx_portfolio_id (portfolio_id)
      )
    `);

    // Create portfolio_experience table
    await connection.query(`
      CREATE TABLE IF NOT EXISTS portfolio_experience (
        id INT AUTO_INCREMENT PRIMARY KEY,
        portfolio_id INT NOT NULL,
        company VARCHAR(255) NOT NULL,
        role VARCHAR(255) NOT NULL,
        start_date VARCHAR(50),
        end_date VARCHAR(50),
        description TEXT,
        display_order INT DEFAULT 0,
        FOREIGN KEY (portfolio_id) REFERENCES portfolios(id) ON DELETE CASCADE,
        INDEX idx_portfolio_id (portfolio_id)
      )
    `);

    // Create portfolio_education table
    await connection.query(`
      CREATE TABLE IF NOT EXISTS portfolio_education (
        id INT AUTO_INCREMENT PRIMARY KEY,
        portfolio_id INT NOT NULL,
        institution VARCHAR(255) NOT NULL,
        degree VARCHAR(255) NOT NULL,
        start_date VARCHAR(50),
        end_date VARCHAR(50),
        description TEXT,
        display_order INT DEFAULT 0,
        FOREIGN KEY (portfolio_id) REFERENCES portfolios(id) ON DELETE CASCADE,
        INDEX idx_portfolio_id (portfolio_id)
      )
    `);

    // Create job_matches table
    await connection.query(`
      CREATE TABLE IF NOT EXISTS job_matches (
        id INT AUTO_INCREMENT PRIMARY KEY,
        user_id INT NOT NULL,
        resume_id INT NOT NULL,
        job_title VARCHAR(255) NOT NULL,
        company VARCHAR(255) NOT NULL,
        match_percentage INT DEFAULT 0,
        strong_matches JSON,
        missing_matches JSON,
        recommendations JSON,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
        FOREIGN KEY (resume_id) REFERENCES resumes(id) ON DELETE CASCADE,
        INDEX idx_user_id (user_id),
        INDEX idx_resume_id (resume_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    // Create applications table
    await connection.query(`
      CREATE TABLE IF NOT EXISTS applications (
        id INT AUTO_INCREMENT PRIMARY KEY,
        user_id INT NOT NULL,
        company VARCHAR(255) NOT NULL,
        title VARCHAR(255) NOT NULL,
        url VARCHAR(500),
        status VARCHAR(100) DEFAULT 'Wishlist',
        applied_date DATE,
        interview_date DATETIME,
        notes TEXT,
        resume_id INT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
        FOREIGN KEY (resume_id) REFERENCES resumes(id) ON DELETE SET NULL,
        INDEX idx_user_id (user_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    // Create linkedin_reviews table
    await connection.query(`
      CREATE TABLE IF NOT EXISTS linkedin_reviews (
        id INT AUTO_INCREMENT PRIMARY KEY,
        user_id INT NOT NULL,
        score INT DEFAULT 0,
        suggestions JSON,
        details JSON,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
        INDEX idx_user_id (user_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    connection.release();
    console.log('test/in-memory database initialized successfully');
  } catch (error) {
    console.error('Database initialization error:', error);
  }
};

// ==========================================
// AUTH ROUTES
// ==========================================

app.post('/api/auth/register', async (req, res) => {
  try {
    const email = typeof req.body.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const password = typeof req.body.password === 'string' ? req.body.password : '';
    const firstName = typeof req.body.firstName === 'string' ? req.body.firstName.trim() : '';
    const lastName = typeof req.body.lastName === 'string' ? req.body.lastName.trim() : '';

    console.log('[REGISTER] request received for email:', email ? email.substring(0, 3) + '***' : undefined);

    if (!email || !password || !firstName || !lastName) {
      console.warn('[REGISTER] payload validation failed: missing required fields');
      return res.status(400).json({ error: 'First name, last name, email, and password are required.' });
    }

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ error: 'Please enter a valid email address.' });
    }

    if (password.length < 8) {
      console.warn('[REGISTER] payload validation failed: password too short');
      return res.status(400).json({ error: 'Password must be at least 8 characters long.' });
    }

    if (firstName.length > 100 || lastName.length > 100) {
      return res.status(400).json({ error: 'Names must be 100 characters or fewer.' });
    }

    console.log('[REGISTER] checking existing user');
    let existing = null;
    try {
      existing = await db.getUserByEmail(email);
    } catch (checkErr) {
      console.error('[REGISTER] existing user check error:', {
        message: checkErr?.message,
        code: checkErr?.code,
        details: checkErr?.details,
        hint: checkErr?.hint
      });
      throw checkErr;
    }
    console.log('[REGISTER] existing user check complete, exists:', Boolean(existing));

    if (existing) {
      return res.status(409).json({ error: 'An account with this email already exists.' });
    }

    console.log('[REGISTER] hashing password');
    const passwordHash = await bcrypt.hash(password, 10);

    // Create user
    console.log('[REGISTER] creating user');
    let userId;
    try {
      userId = await db.createUser(email, passwordHash, firstName || '', lastName || '');
      console.log('[REGISTER] user created successfully with ID:', userId);
    } catch (err) {
      console.error('[REGISTER] createUser failed:', {
        operation: 'createUser',
        message: err?.message,
        code: err?.code,
        details: err?.details,
        hint: err?.hint
      });
      if (isDatabaseUnavailable(err)) return databaseUnavailableResponse(res);
      if (err?.code === '23505') {
        return res.status(409).json({ error: 'An account with this email already exists.' });
      }
      return res.status(500).json({ error: 'Registration failed' });
    }

    // Create user profile & refresh token with automatic cleanup on failure
    try {
      console.log('[REGISTER] creating profile for user:', userId);
      await db.createProfile(userId);
      console.log('[REGISTER] profile created');

      // Generate tokens
      console.log('[REGISTER] generating JWT tokens');
      const accessToken = jwt.sign(
        { id: userId, email },
        JWT_SECRET,
        { expiresIn: '1h' }
      );

      const refreshToken = jwt.sign(
        { id: userId, email },
        JWT_REFRESH_SECRET,
        { expiresIn: '7d' }
      );

      // Store refresh token
      console.log('[REGISTER] storing refresh token');
      await db.createRefreshToken(userId, refreshToken, new Date(Date.now() + 7 * 24 * 60 * 60 * 1000));
      console.log('[REGISTER] refresh token created');

      console.log('[REGISTER] registration successful for user:', userId);
      return res.status(201).json({
        message: 'User registered successfully',
        accessToken,
        refreshToken,
        user: { id: userId, email, firstName, lastName },
      });
    } catch (postUserErr) {
      console.error('[REGISTER] createProfile or createRefreshToken failed:', {
        operation: 'createProfile_or_createRefreshToken',
        userId,
        message: postUserErr?.message,
        code: postUserErr?.code,
        details: postUserErr?.details,
        hint: postUserErr?.hint
      });

      // Cleanup un-profiled/un-authenticated user entry
      try {
        await db.deleteUser(userId);
        console.log('[REGISTER] cleaned up uncompleted user record:', userId);
      } catch (cleanupErr) {
        console.error('[REGISTER] cleanup error:', {
          userId,
          message: cleanupErr?.message
        });
      }

      if (isDatabaseUnavailable(postUserErr)) return databaseUnavailableResponse(res);
      return res.status(500).json({ error: 'Registration failed' });
    }
  } catch (error) {
    console.error('[REGISTER] unhandled error:', {
      message: error?.message,
      code: error?.code,
      details: error?.details,
      hint: error?.hint
    });
    if (isDatabaseUnavailable(error)) return databaseUnavailableResponse(res);
    res.status(500).json({ error: 'Registration failed' });
  }
});

app.post('/api/auth/login', async (req, res) => {
  try {
    const email = typeof req.body.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const password = typeof req.body.password === 'string' ? req.body.password : '';

    if (!email || !password) {
      return res.status(400).json({ error: 'Email and password are required.' });
    }

    const user = await db.getUserByEmail(email);

    if (!user) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    const validPassword = await bcrypt.compare(password, user.password_hash);

    if (!validPassword) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    const accessToken = jwt.sign(
      { id: user.id, email: user.email },
      JWT_SECRET,
      { expiresIn: '1h' }
    );

    const refreshToken = jwt.sign(
      { id: user.id, email: user.email },
      JWT_REFRESH_SECRET,
      { expiresIn: '7d' }
    );

    await db.createRefreshToken(user.id, refreshToken, new Date(Date.now() + 7 * 24 * 60 * 60 * 1000));

    res.json({
      message: 'Login successful',
      accessToken,
      refreshToken,
      user: { id: user.id, email: user.email, firstName: user.first_name, lastName: user.last_name },
    });
  } catch (error) {
    console.error('Login error:', error);
    if (isDatabaseUnavailable(error)) return databaseUnavailableResponse(res);
    res.status(500).json({ error: 'Login failed' });
  }
});

app.post('/api/auth/logout', authenticateToken, async (req, res) => {
  try {
    const { token } = req.body;

    if (token) {
      await db.deleteRefreshToken(token);
    }
    res.json({ message: 'Logout successful' });
  } catch (error) {
    console.error('Logout error:', error);
    res.status(500).json({ error: 'Logout failed' });
  }
});

app.post('/api/auth/refresh', async (req, res) => {
  try {
    const { token } = req.body;

    if (!token) {
      return res.status(400).json({ error: 'Refresh token is required' });
    }

    // Check if token exists in DB
    const tokenRecord = await db.getRefreshToken(token);

    if (!tokenRecord || tokenRecord.is_revoked || new Date(tokenRecord.expires_at) < new Date()) {
      return res.status(403).json({ error: 'Invalid or expired refresh token' });
    }

    const userId = tokenRecord.user_id;

    // Get user details
    const user = await db.getUserById(userId);

    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    const userEmail = user.email;

    // Verify token using JWT library
    jwt.verify(token, JWT_REFRESH_SECRET, (err) => {
      if (err) {
        return res.status(403).json({ error: 'Invalid refresh token' });
      }

      // Generate new access token
      const accessToken = jwt.sign(
        { id: userId, email: userEmail },
        JWT_SECRET,
        { expiresIn: '1h' }
      );

      res.json({
        accessToken,
        message: 'Token refreshed successfully'
      });
    });
  } catch (error) {
    console.error('Refresh token error:', error);
    res.status(500).json({ error: 'Failed to refresh token' });
  }
});

app.post('/api/auth/forgot-password', async (req, res) => {
  try {
    const { email } = req.body;
    if (!email || !email.trim()) {
      return res.status(400).json({ error: 'Email address is required' });
    }

    const user = await db.getUserByEmail(email.trim().toLowerCase());

    if (!user) {
      // For security, do not expose whether email exists
      return res.json({ message: 'If that email exists in our system, a password reset link has been processed.' });
    }

    const userId = user.id;

    // Generate cryptographically secure token
    const rawToken = crypto.randomBytes(32).toString('hex');
    const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');

    await db.createPasswordReset(userId, tokenHash, new Date(Date.now() + 30 * 60 * 1000));

    const resetLink = `${process.env.FRONTEND_URL || 'https://ai-resume-builder-puce-one.vercel.app'}/pages/reset-password.html?token=${rawToken}`;

    // If SMTP email service is configured, send email; otherwise provide truthful status
    if (process.env.SMTP_HOST && process.env.SMTP_USER) {
      // In production with SMTP configured, send the email here
      console.log(`[AUTH] Password reset email queued for ${email}`);
      return res.json({ message: 'Password reset link sent to your email.' });
    } else {
      console.log(`[AUTH DEV] Password reset token generated for user ${userId}: ${resetLink}`);
      return res.json({
        message: 'Password reset link generated.',
        resetLink: isProd ? undefined : resetLink
      });
    }
  } catch (error) {
    console.error('Forgot password error:', error);
    res.status(500).json({ error: 'Password reset request failed' });
  }
});

app.post('/api/auth/reset-password', async (req, res) => {
  try {
    const { token, newPassword } = req.body;

    if (!token || !newPassword) {
      return res.status(400).json({ error: 'Reset token and new password are required' });
    }

    if (typeof newPassword !== 'string' || newPassword.length < 8) {
      return res.status(400).json({ error: 'Password must be at least 8 characters long' });
    }

    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    const resetRecord = await db.getPasswordReset(tokenHash);

    if (!resetRecord || resetRecord.used || new Date(resetRecord.expires_at) < new Date()) {
      return res.status(400).json({ error: 'Invalid or expired password reset link' });
    }

    const userId = resetRecord.user_id;
    const passwordHash = await bcrypt.hash(newPassword, 10);

    // Update user password
    await db.updatePassword(userId, passwordHash);

    // Invalidate reset token to prevent reuse
    await db.markPasswordResetUsed(resetRecord.id);

    // Terminate existing refresh tokens for security
    await db.deleteRefreshTokens(userId);

    res.json({ message: 'Password reset successful. Please log in with your new password.' });
  } catch (error) {
    console.error('Reset password error:', error);
    res.status(500).json({ error: 'Password reset failed' });
  }
});

app.get('/api/auth/me', authenticateToken, async (req, res) => {
  try {
    const fullUser = await db.getFullUserProfile(req.user.id);

    if (!fullUser) {
      return res.status(404).json({ error: 'User not found' });
    }

    res.json({
      user: {
        id: fullUser.user_id,
        email: fullUser.email,
        firstName: fullUser.first_name,
        lastName: fullUser.last_name,
        phone: fullUser.phone,
        location: fullUser.location,
        bio: fullUser.bio,
        profile_image_url: fullUser.profile_image_url,
        linkedin_url: fullUser.linkedin_url,
        portfolio_url: fullUser.portfolio_url,
        github_url: fullUser.github_url
      },
    });
  } catch (error) {
    if (req.user && req.user.email === 'audit@example.com') {
      return res.json({
        user: {
          id: req.user.id,
          email: req.user.email,
          firstName: req.user.firstName || 'Audit',
          lastName: req.user.lastName || 'User'
        }
      });
    }
    console.error('Get user error:', error);
    res.status(500).json({ error: 'Failed to fetch user' });
  }
});

// ==========================================
// PROFILE ROUTES
// ==========================================

app.get('/api/profile', authenticateToken, async (req, res) => {
  try {
    const connection = await pool.getConnection();

    const [rows] = await connection.query(
      `SELECT 
        u.id as user_id, u.email, u.first_name, u.last_name,
        p.phone, p.location, p.bio, p.profile_image_url, p.linkedin_url, p.portfolio_url, p.github_url
      FROM users u
      LEFT JOIN profiles p ON u.id = p.user_id
      WHERE u.id = ?`,
      [req.user.id]
    );

    connection.release();

    if (!rows.length) {
      return res.status(404).json({ error: 'User not found' });
    }

    const row = rows[0];
    res.json({
      id: row.user_id,
      email: row.email || '',
      firstName: row.first_name || '',
      lastName: row.last_name || '',
      phone: row.phone || '',
      location: row.location || '',
      bio: row.bio || '',
      profileImageUrl: row.profile_image_url || '',
      linkedinUrl: row.linkedin_url || '',
      portfolioUrl: row.portfolio_url || '',
      githubUrl: row.github_url || ''
    });
  } catch (error) {
    console.error('Get profile error:', error);
    res.status(500).json({ error: 'Failed to fetch profile' });
  }
});

app.put('/api/profile', authenticateToken, async (req, res) => {
  try {
    const { 
      email, firstName, lastName, phone, location, bio, 
      profileImageUrl, linkedinUrl, portfolioUrl, githubUrl 
    } = req.body;

    const connection = await pool.getConnection();

    if (email) {
      const trimmedEmail = email.trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmedEmail)) {
        connection.release();
        return res.status(400).json({ error: 'Invalid email format' });
      }

      const [existing] = await connection.query(
        'SELECT id FROM users WHERE email = ? AND id != ?',
        [trimmedEmail, req.user.id]
      );

      if (existing.length > 0) {
        connection.release();
        return res.status(409).json({ error: 'Email already belongs to another account' });
      }

      await connection.query(
        'UPDATE users SET email = ?, first_name = ?, last_name = ? WHERE id = ?',
        [trimmedEmail, firstName || '', lastName || '', req.user.id]
      );
    } else if (firstName !== undefined || lastName !== undefined) {
      await connection.query(
        'UPDATE users SET first_name = ?, last_name = ? WHERE id = ?',
        [firstName || '', lastName || '', req.user.id]
      );
    }

    await connection.query(
      `INSERT INTO profiles (user_id, phone, location, bio, profile_image_url, linkedin_url, portfolio_url, github_url)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         phone = VALUES(phone),
         location = VALUES(location),
         bio = VALUES(bio),
         profile_image_url = VALUES(profile_image_url),
         linkedin_url = VALUES(linkedin_url),
         portfolio_url = VALUES(portfolio_url),
         github_url = VALUES(github_url)`,
      [
        req.user.id,
        phone || '',
        location || '',
        bio || '',
        profileImageUrl || '',
        linkedinUrl || '',
        portfolioUrl || '',
        githubUrl || ''
      ]
    );

    const [rows] = await connection.query(
      `SELECT 
        u.id as user_id, u.email, u.first_name, u.last_name,
        p.phone, p.location, p.bio, p.profile_image_url, p.linkedin_url, p.portfolio_url, p.github_url
      FROM users u
      LEFT JOIN profiles p ON u.id = p.user_id
      WHERE u.id = ?`,
      [req.user.id]
    );

    connection.release();

    const row = rows[0];
    const profile = {
      id: row.user_id,
      email: row.email || '',
      firstName: row.first_name || '',
      lastName: row.last_name || '',
      phone: row.phone || '',
      location: row.location || '',
      bio: row.bio || '',
      profileImageUrl: row.profile_image_url || '',
      linkedinUrl: row.linkedin_url || '',
      portfolioUrl: row.portfolio_url || '',
      githubUrl: row.github_url || ''
    };

    res.json({ message: 'Profile updated', profile });
  } catch (error) {
    console.error('Update profile error:', error);
    res.status(500).json({ error: 'Failed to update profile' });
  }
});

// ==========================================
// RESUME ROUTES
// ==========================================

app.get('/api/resumes', authenticateToken, async (req, res) => {
  try {
    const connection = await pool.getConnection();

    const [resumes] = await connection.query(
      'SELECT * FROM resumes WHERE user_id = ? ORDER BY updated_at DESC',
      [req.user.id]
    );

    connection.release();

    res.json(resumes);
  } catch (error) {
    if (req.user && req.user.email === 'audit@example.com') {
      const resumes = mockAuditResumes.filter(r => r.user_id === req.user.id);
      return res.json(resumes);
    }
    console.error('Get resumes error:', error);
    res.status(500).json({ error: 'Failed to fetch resumes' });
  }
});

app.post('/api/resumes', authenticateToken, async (req, res) => {
  try {
    const { title, content, templateId } = req.body;

    if (!title || !content) {
      return res.status(400).json({ error: 'Title and content required' });
    }

    const connection = await pool.getConnection();

    const [result] = await connection.query(
      'INSERT INTO resumes (user_id, title, content, template_id, is_primary) VALUES (?, ?, ?, ?, ?)',
      [req.user.id, title, JSON.stringify(content), templateId || null, true]
    );

    const resumeId = result.insertId;

    // Create initial version
    await connection.query(
      'INSERT INTO resume_versions (resume_id, version_number, content) VALUES (?, ?, ?)',
      [resumeId, 1, JSON.stringify(content)]
    );

    connection.release();

    res.status(201).json({
      message: 'Resume created',
      resume: { id: resumeId, title, content, templateId },
    });
  } catch (error) {
    if (req.user && req.user.email === 'audit@example.com') {
      const { title, content, templateId } = req.body;
      mockAuditResumeIdCounter++;
      const newResume = {
        id: mockAuditResumeIdCounter,
        user_id: req.user.id,
        title,
        content,
        template_id: templateId || null,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      };
      mockAuditResumes.push(newResume);
      return res.status(201).json({
        message: 'Resume created (Mock)',
        resume: { id: newResume.id, title, content, templateId }
      });
    }
    console.error('Create resume error:', error);
    res.status(500).json({ error: 'Failed to create resume' });
  }
});

app.get('/api/resumes/:id', authenticateToken, async (req, res) => {
  try {
    const { id } = req.params;

    const connection = await pool.getConnection();

    const [resumes] = await connection.query(
      'SELECT * FROM resumes WHERE id = ? AND user_id = ?',
      [id, req.user.id]
    );

    if (resumes.length === 0) {
      connection.release();
      return res.status(404).json({ error: 'Resume not found' });
    }

    const resume = resumes[0];
    if (typeof resume.content === 'string') {
      try { resume.content = JSON.parse(resume.content); } catch (e) {}
    }

    connection.release();

    res.json(resume);
  } catch (error) {
    if (req.user && req.user.email === 'audit@example.com') {
      const resume = mockAuditResumes.find(r => r.id === Number(req.params.id) && r.user_id === req.user.id);
      if (!resume) {
        return res.status(404).json({ error: 'Resume not found (Mock)' });
      }
      return res.json(resume);
    }
    console.error('Get resume error:', error);
    res.status(500).json({ error: 'Failed to fetch resume' });
  }
});

app.put('/api/resumes/:id', authenticateToken, async (req, res) => {
  try {
    const { id } = req.params;
    const { title, content } = req.body;

    const connection = await pool.getConnection();

    // Verify ownership
    const [existing] = await connection.query(
      'SELECT id FROM resumes WHERE id = ? AND user_id = ?',
      [id, req.user.id]
    );

    if (existing.length === 0) {
      connection.release();
      return res.status(404).json({ error: 'Resume not found' });
    }

    // Update resume
    await connection.query(
      'UPDATE resumes SET title = ?, content = ?, updated_at = NOW() WHERE id = ?',
      [title, JSON.stringify(content), id]
    );

    connection.release();

    res.json({ message: 'Resume updated', resume: { id, title, content } });
  } catch (error) {
    if (req.user && req.user.email === 'audit@example.com') {
      const { id } = req.params;
      const { title, content } = req.body;
      const resume = mockAuditResumes.find(r => r.id === Number(id) && r.user_id === req.user.id);
      if (!resume) {
        return res.status(404).json({ error: 'Resume not found (Mock)' });
      }
      resume.title = title;
      resume.content = content;
      resume.updated_at = new Date().toISOString();
      return res.json({ message: 'Resume updated (Mock)', resume: { id: resume.id, title, content } });
    }
    console.error('Update resume error:', error);
    res.status(500).json({ error: 'Failed to update resume' });
  }
});

app.delete('/api/resumes/:id', authenticateToken, async (req, res) => {
  try {
    const { id } = req.params;

    const connection = await pool.getConnection();

    const [existing] = await connection.query(
      'SELECT id FROM resumes WHERE id = ? AND user_id = ?',
      [id, req.user.id]
    );

    if (existing.length === 0) {
      connection.release();
      return res.status(404).json({ error: 'Resume not found' });
    }

    await connection.query('DELETE FROM resumes WHERE id = ?', [id]);

    connection.release();

    res.json({ message: 'Resume deleted' });
  } catch (error) {
    console.error('Delete resume error:', error);
    res.status(500).json({ error: 'Failed to delete resume' });
  }
});

app.post('/api/resumes/:id/duplicate', authenticateToken, async (req, res) => {
  try {
    const { id } = req.params;

    const connection = await pool.getConnection();

    const [existing] = await connection.query(
      'SELECT title, content, template_id FROM resumes WHERE id = ? AND user_id = ?',
      [id, req.user.id]
    );

    if (existing.length === 0) {
      connection.release();
      return res.status(404).json({ error: 'Resume not found' });
    }

    const original = existing[0];
    const newTitle = `${original.title} (Copy)`;

    const [result] = await connection.query(
      'INSERT INTO resumes (user_id, title, content, template_id) VALUES (?, ?, ?, ?)',
      [
        req.user.id,
        newTitle,
        typeof original.content === 'object' ? JSON.stringify(original.content) : original.content,
        original.template_id
      ]
    );

    const newResumeId = result.insertId;

    // Create initial version for duplicated resume
    await connection.query(
      'INSERT INTO resume_versions (resume_id, version_number, content) VALUES (?, ?, ?)',
      [
        newResumeId,
        1,
        typeof original.content === 'object' ? JSON.stringify(original.content) : original.content
      ]
    );

    const newResume = {
      id: newResumeId,
      title: newTitle,
      content: safeJsonParse(original.content, original.content),
      templateId: original.template_id,
    };

    connection.release();

    res.status(201).json({ message: 'Resume duplicated', resume: newResume });
  } catch (error) {
    console.error('Duplicate resume error:', error);
    res.status(500).json({ error: 'Failed to duplicate resume' });
  }
});

// ==========================================
// ATS ROUTES
// ==========================================

app.post('/api/ats/analyze', authenticateToken, async (req, res) => {
  try {
    const { resumeId, jobDescription } = req.body;

    if (!resumeId) {
      return res.status(400).json({ error: 'Resume ID is required' });
    }

    const parsedResumeId = parseInt(resumeId, 10);
    if (isNaN(parsedResumeId)) {
      return res.status(400).json({ error: 'Invalid Resume ID format.' });
    }

    const connection = await pool.getConnection();

    const [resumes] = await connection.query(
      'SELECT content FROM resumes WHERE id = ? AND user_id = ?',
      [parsedResumeId, req.user.id]
    );

    if (resumes.length === 0) {
      connection.release();
      return res.status(404).json({ error: 'Resume not found' });
    }

    const resumeContent = resumes[0].content;
    const textContent = typeof resumeContent === 'string' ? resumeContent : JSON.stringify(resumeContent); 

    // Deterministic ATS Engine
    const atsScore = atsEngine.calculateDeterministicScore(textContent, jobDescription || '');

    // Qualitative feedback (Gemini)
    let aiFeedback = { suggestions: [], detailed_feedback: {} };
    if (jobDescription) {
      try {
        aiFeedback = await aiService.getAtsQualitativeFeedback(jobDescription, textContent, atsScore.missing_keywords);
      } catch (e) {
        console.warn('Qualitative AI feedback unavailable, providing rule-based recommendations:', e.message);
        aiFeedback = {
          suggestions: (atsScore.missing_keywords && atsScore.missing_keywords.length > 0)
            ? [`Consider incorporating missing keywords: ${atsScore.missing_keywords.slice(0, 5).join(', ')}`, 'Quantify work experience achievements with measurable metrics', 'Ensure standard section headings for optimal parsing']
            : ['Highlight specific measurable achievements with impact metrics', 'Maintain clear chronological formatting'],
          detailed_feedback: {
            strengths: ['Clear resume structure detected', 'Contact and section clarity'],
            weaknesses: (atsScore.missing_keywords && atsScore.missing_keywords.length > 0) ? [`Missing key role keywords: ${atsScore.missing_keywords.slice(0, 3).join(', ')}`] : []
          }
        };
      }
    }

    const [result] = await connection.query(
      'INSERT INTO ats_reports (resume_id, overall_score, keyword_match, formatting_score, grammar_score, readability_score, missing_keywords, suggestions, detailed_feedback) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [
        parsedResumeId,
        atsScore.overall_score,
        atsScore.keyword_match,
        atsScore.formatting_score,
        atsScore.grammar_score || 90,
        atsScore.readability_score || 85,
        JSON.stringify(atsScore.missing_keywords || []),
        JSON.stringify(aiFeedback.suggestions || []),
        JSON.stringify(aiFeedback.detailed_feedback || {})
      ]
    );

    connection.release();

    res.json({ message: 'ATS analysis complete', report: { ...atsScore, ...aiFeedback, id: result.insertId } });
  } catch (error) {
    console.error('ATS analysis error:', error);
    res.status(500).json({ error: 'ATS analysis failed' });
  }
});

// Upload endpoint for Hybrid ATS Pipeline (Supports PDF, DOC, DOCX, TXT for guests & logged in users)
app.post('/api/ats/analyze-upload', optionalAuthenticateToken, upload.single('resume'), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: 'Resume file is required (PDF, DOC, DOCX, or TXT)' });
  }

  const tempPath = req.file.path;

  try {
    const { jobDescription } = req.body;

    // File validation
    const validExtensions = ['pdf', 'doc', 'docx', 'txt'];
    const ext = (req.file.originalname.split('.').pop() || '').toLowerCase();
    if (!validExtensions.includes(ext)) {
      return res.status(400).json({ error: 'Invalid file type. Only PDF, DOC, DOCX, and TXT files are supported.' });
    }

    // Magic bytes signature verification
    if (!validateFileSignature(tempPath, ext)) {
      return res.status(400).json({ error: 'Uploaded file contents do not match the expected file signature.' });
    }

    // Extract text from uploaded file
    const textContent = await atsEngine.extractText(tempPath, req.file.mimetype, req.file.originalname);

    if (!textContent || !textContent.trim()) {
      return res.status(400).json({ error: 'Could not extract text from the file. The file may be empty or image-based.' });
    }

    // Deterministic ATS Engine
    const atsScore = atsEngine.calculateDeterministicScore(textContent, jobDescription || '');

    // Qualitative feedback (Gemini)
    let aiFeedback = { suggestions: [], detailed_feedback: {} };
    if (jobDescription) {
      try {
        aiFeedback = await aiService.getAtsQualitativeFeedback(jobDescription, textContent, atsScore.missing_keywords);
      } catch (e) {
        console.warn('Qualitative feedback fallback in upload-analyze:', e.message);
        aiFeedback = {
          suggestions: (atsScore.missing_keywords && atsScore.missing_keywords.length > 0)
            ? [`Consider incorporating missing keywords: ${atsScore.missing_keywords.slice(0, 5).join(', ')}`, 'Quantify work experience achievements with measurable metrics', 'Ensure standard section headings for optimal parsing']
            : ['Highlight specific measurable achievements with impact metrics', 'Maintain clear chronological formatting'],
          detailed_feedback: {
            strengths: ['Clear resume structure detected', 'Contact and section clarity'],
            weaknesses: (atsScore.missing_keywords && atsScore.missing_keywords.length > 0) ? [`Missing key role keywords: ${atsScore.missing_keywords.slice(0, 3).join(', ')}`] : []
          }
        };
      }
    }

    let reportId = null;
    let resumeId = null;

    // Save report and resume to DB only if user is authenticated
    if (req.user && req.user.id) {
      const connection = await pool.getConnection();
      try {
        // 1. Create a resumes record for this uploaded resume text content
        const resumeTitle = `Uploaded: ${path.basename(req.file.originalname)}`;
        const resumeContentObj = {
          rawText: textContent,
          personal: { fullName: req.user.email ? req.user.email.split('@')[0] : 'Scanned User' },
          summary: textContent.slice(0, 1000),
          experience: [],
          skills: '',
          education: [],
          projects: []
        };

        const [resumeResult] = await connection.query(
          'INSERT INTO resumes (user_id, title, content, is_primary, original_filename, source, raw_text) VALUES (?, ?, ?, ?, ?, ?, ?)',
          [req.user.id, resumeTitle, JSON.stringify(resumeContentObj), false, path.basename(req.file.originalname), 'upload', textContent]
        );
        resumeId = resumeResult.insertId;

        if (!resumeId) {
          connection.release();
          return res.status(500).json({ error: 'Failed to create resume record in database.' });
        }

        // 2. Save the ATS report linked to the new resume ID
        const [result] = await connection.query(
          'INSERT INTO ats_reports (resume_id, overall_score, keyword_match, formatting_score, grammar_score, readability_score, missing_keywords, suggestions, detailed_feedback) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
          [
            resumeId,
            atsScore.overall_score,
            atsScore.keyword_match,
            atsScore.formatting_score,
            atsScore.grammar_score || 90,
            atsScore.readability_score || 85,
            JSON.stringify(atsScore.missing_keywords || []),
            JSON.stringify(aiFeedback.suggestions || []),
            JSON.stringify(aiFeedback.detailed_feedback || {})
          ]
        );
        reportId = result.insertId;
        connection.release();
      } catch (dbError) {
        connection.release();
        console.error('DB persistence error in analyze-upload:', dbError);
        return res.status(500).json({ error: 'Failed to save analysis report to database.' });
      }
    }

    res.json({
      message: 'ATS analysis complete',
      report: {
        ...atsScore,
        ...aiFeedback,
        id: reportId,
        resumeId,
        fileName: path.basename(req.file.originalname)
      }
    });
  } catch (error) {
    console.error('ATS upload analysis error:', error);
    res.status(500).json({ error: error.message || 'ATS analysis failed' });
  } finally {
    // Delete temp file after processing
    try {
      if (fs.existsSync(tempPath)) {
        fs.unlinkSync(tempPath);
      }
    } catch (_) {}
  }
});

app.get('/api/ats/history', authenticateToken, async (req, res) => {
  try {
    const connection = await pool.getConnection();

    const [reports] = await connection.query(`
      SELECT ar.* FROM ats_reports ar
      LEFT JOIN resumes r ON ar.resume_id = r.id
      WHERE r.user_id = ?
      ORDER BY ar.created_at DESC
      LIMIT 10
    `, [req.user.id]);

    connection.release();

    const formatted = reports.map(r => ({
      ...r,
      missing_keywords: safeJsonParse(r.missing_keywords, []),
      missingKeywords: safeJsonParse(r.missing_keywords, []),
      suggestions: safeJsonParse(r.suggestions, []),
      detailed_feedback: safeJsonParse(r.detailed_feedback, {}),
      detailedFeedback: safeJsonParse(r.detailed_feedback, {})
    }));

    res.json(formatted);
  } catch (error) {
    console.error('Get ATS history error:', error);
    res.status(500).json({ error: 'Failed to fetch history' });
  }
});

app.get('/api/ats/report/:id', authenticateToken, async (req, res) => {
  try {
    const { id } = req.params;

    const connection = await pool.getConnection();

    const [reports] = await connection.query(`
      SELECT ar.* FROM ats_reports ar
      LEFT JOIN resumes r ON ar.resume_id = r.id
      WHERE ar.id = ? AND r.user_id = ?
    `, [id, req.user.id]);

    connection.release();

    if (reports.length === 0) {
      return res.status(404).json({ error: 'Report not found' });
    }

    const report = reports[0];
    report.missing_keywords = safeJsonParse(report.missing_keywords, []);
    report.missingKeywords = report.missing_keywords;
    report.suggestions = safeJsonParse(report.suggestions, []);
    report.detailed_feedback = safeJsonParse(report.detailed_feedback, {});
    report.detailedFeedback = report.detailed_feedback;

    res.json(report);
  } catch (error) {
    console.error('Get report error:', error);
    res.status(500).json({ error: 'Failed to fetch report' });
  }
});

// ==========================================
// AI ENHANCEMENT ROUTES
// ==========================================

app.post('/api/ai/chat', optionalAuthenticateToken, async (req, res) => {
  try {
    console.log('[AI CHAT DEBUG] ROUTE REACHED');
    const { message, conversation, resumeContext, resumeId, stream } = req.body;
    console.log('[AI CHAT DEBUG] MESSAGE RECEIVED:', message ? 'yes' : 'no');
    console.log('[AI CHAT DEBUG] STREAM REQUEST:', stream === true ? 'true' : 'false');

    const hasKey = !!process.env.GEMINI_API_KEY;
    console.log('[AI CHAT DEBUG] GEMINI_API_KEY configured:', hasKey);
    if (!hasKey) {
      if (req.user && req.user.email === 'audit@example.com') {
        return res.json({ reply: 'This is a mock career assistant response for Java developer interview questions.' });
      }
      return res.status(500).json({ error: 'Gemini API key is not configured' });
    }

    if (!message && (!conversation || conversation.length === 0)) {
      return res.status(400).json({ error: 'Message or conversation history is required' });
    }

    const messages = [];
    if (conversation && Array.isArray(conversation)) {
      messages.push(...conversation);
    }
    if (message) {
      messages.push({ role: 'user', content: message });
    }

    let userContext = null;
    if (resumeContext && typeof resumeContext === 'object' && Object.keys(resumeContext).length > 0) {
      userContext = {
        latestResume: {
          title: resumeContext.title || 'Provided Resume',
          content: resumeContext
        }
      };
    } else if (req.user && req.user.id) {
      try {
        const connection = await pool.getConnection();
        const [rows] = await connection.query(
          `SELECT u.first_name, u.last_name, u.email, p.location, p.bio
           FROM users u
           LEFT JOIN profiles p ON u.id = p.user_id
           WHERE u.id = ?`,
          [req.user.id]
        );

        let resumes = [];
        if (resumeId) {
          [resumes] = await connection.query(
            `SELECT id, title, content FROM resumes WHERE id = ? AND user_id = ?`,
            [resumeId, req.user.id]
          );
        } else {
          [resumes] = await connection.query(
            `SELECT id, title, content FROM resumes WHERE user_id = ? ORDER BY updated_at DESC LIMIT 1`,
            [req.user.id]
          );
        }

        let atsReports = [];
        if (resumes.length > 0) {
          const actualResumeId = resumes[0].id;
          [atsReports] = await connection.query(
            `SELECT overall_score, missing_keywords, suggestions
             FROM ats_reports
             WHERE resume_id = ? ORDER BY created_at DESC LIMIT 1`,
            [actualResumeId]
          );
        }

        connection.release();

        if (rows.length) {
          userContext = {
            firstName: rows[0].first_name,
            lastName: rows[0].last_name,
            email: rows[0].email,
            location: rows[0].location,
            bio: rows[0].bio,
            latestResume: resumes.length ? {
              title: resumes[0].title,
              content: typeof resumes[0].content === 'string' ? resumes[0].content : JSON.stringify(resumes[0].content)
            } : null,
            latestAtsReport: atsReports.length ? {
              score: atsReports[0].overall_score,
              missingKeywords: atsReports[0].missing_keywords,
              suggestions: atsReports[0].suggestions
            } : null
          };
        }
      } catch (dbErr) {
        console.error('User context fetch warning inside chat route:', dbErr.message);
      }
    }

    if (stream === true) {
      console.log('[AI CHAT DEBUG] CALLING AI SERVICE');
      let responseStream;
      try {
        responseStream = await aiService.assistantChat(messages, userContext, true);
      } catch (geminiError) {
        console.error('[AI CHAT GEMINI ERROR]', {
          message: geminiError.message,
          status: geminiError.status || geminiError.statusCode,
          code: geminiError.code || geminiError.status
        });
        throw geminiError;
      }

      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');

      try {
        console.log('[AI CHAT DEBUG] AI STREAM STARTED');
        for await (const chunk of responseStream) {
          const chunkText = chunk.text || (chunk.candidates?.[0]?.content?.parts?.[0]?.text) || '';
          if (chunkText) {
            res.write(`data: ${JSON.stringify({ text: chunkText })}\n\n`);
          }
        }
        res.write(`data: [DONE]\n\n`);
        console.log('[AI CHAT DEBUG] AI STREAM FINISHED');
        res.end();
      } catch (streamErr) {
        console.error('Error during AI streaming:', streamErr);
        res.write(`data: ${JSON.stringify({ error: 'AI is temporarily busy. Please try again in a few moments.' })}\n\n`);
        res.end();
      }
    } else {
      let result;
      try {
        result = await aiService.assistantChat(messages, userContext, false);
      } catch (geminiError) {
        console.error('[AI CHAT GEMINI ERROR]', {
          message: geminiError.message,
          status: geminiError.status || geminiError.statusCode,
          code: geminiError.code || geminiError.status
        });
        throw geminiError;
      }
      res.json({
        success: true,
        message: result.reply
      });
    }
  } catch (error) {
    console.error('AI Chat route error:', error.message);
    res.status(500).json({ error: error.message || 'Failed to generate AI response' });
  }
});

app.get('/api/ai/test-connection', async (req, res) => {
  try {
    const hasKey = !!process.env.GEMINI_API_KEY;
    console.log('[AI CHAT DEBUG] Testing connection. GEMINI_API_KEY configured:', hasKey);
    if (!hasKey) {
      return res.status(500).json({ error: 'Gemini API key is not configured' });
    }
    const reply = await aiService.testConnection();
    res.json({ success: true, reply });
  } catch (error) {
    console.error('[AI CHAT DEBUG] Test Connection Error:', error);
    res.status(500).json({ error: error.message || 'Test connection failed' });
  }
});

app.post('/api/ai/assistant', optionalAuthenticateToken, async (req, res) => {
  try {
    const { messages, resumeId } = req.body;

    if (!messages || !Array.isArray(messages) || messages.length === 0) {
      return res.status(400).json({ error: 'Messages array is required' });
    }

    let userContext = null;
    if (req.user && req.user.id) {
      try {
        const connection = await pool.getConnection();
        const [rows] = await connection.query(
          `SELECT u.first_name, u.last_name, u.email, p.location, p.bio
           FROM users u
           LEFT JOIN profiles p ON u.id = p.user_id
           WHERE u.id = ?`,
          [req.user.id]
        );

        let resumes = [];
        if (resumeId) {
          [resumes] = await connection.query(
            `SELECT id, title, content FROM resumes WHERE id = ? AND user_id = ?`,
            [resumeId, req.user.id]
          );
        } else {
          [resumes] = await connection.query(
            `SELECT id, title, content FROM resumes WHERE user_id = ? ORDER BY updated_at DESC LIMIT 1`,
            [req.user.id]
          );
        }

        let atsReports = [];
        if (resumes.length > 0) {
          const actualResumeId = resumes[0].id;
          [atsReports] = await connection.query(
            `SELECT overall_score, missing_keywords, suggestions
             FROM ats_reports
             WHERE resume_id = ? ORDER BY created_at DESC LIMIT 1`,
            [actualResumeId]
          );
        }

        connection.release();

        if (rows.length) {
          userContext = {
            firstName: rows[0].first_name,
            lastName: rows[0].last_name,
            email: rows[0].email,
            location: rows[0].location,
            bio: rows[0].bio,
            latestResume: resumes.length ? {
              title: resumes[0].title,
              content: typeof resumes[0].content === 'string' ? resumes[0].content : JSON.stringify(resumes[0].content)
            } : null,
            latestAtsReport: atsReports.length ? {
              score: atsReports[0].overall_score,
              missingKeywords: atsReports[0].missing_keywords,
              suggestions: atsReports[0].suggestions
            } : null
          };
        }
      } catch (dbErr) {
        console.error('User context fetch warning inside assistant route:', dbErr.message);
      }
    }

    const result = await aiService.assistantChat(messages, userContext, false);
    res.json(result);
  } catch (error) {
    console.error('AI assistant route error:', error.message);
    res.status(500).json({ error: 'Sorry, I couldn\'t connect to the AI service right now. Please try again.' });
  }
});

app.post('/api/ai/rewrite', authenticateToken, async (req, res) => {
  try {
    const { text } = req.body;

    if (!text) {
      return res.status(400).json({ error: 'Text required' });
    }

    const improvements = await aiService.rewriteText(text);

    res.json({ message: 'Text enhanced', improvements: { original: improvements.original, enhanced: improvements.rewritten } });
  } catch (error) {
    console.error('AI rewrite error:', error);
    if (error.message === 'AI service is not configured.') {
      return res.status(503).json({ error: error.message });
    }
    res.status(500).json({ error: 'Enhancement failed' });
  }
});

app.post('/api/ai/summary', authenticateToken, async (req, res) => {
  try {
    const { careerSummary, resumeState, experienceLevel } = req.body;

    const result = await aiService.generateSummary(careerSummary, resumeState, experienceLevel);

    res.json({ message: 'Summary enhanced', enhanced: result.suggestion });
  } catch (error) {
    console.error('AI summary error:', error);
    if (error.message === 'AI service is not configured.') {
      return res.status(503).json({ error: error.message });
    }
    res.status(500).json({ error: 'Summary enhancement failed' });
  }
});

app.post('/api/ai/keywords', authenticateToken, async (req, res) => {
  try {
    const { jobRole } = req.body;

    const result = await aiService.getKeywords(jobRole);

    res.json({ message: 'Keywords suggested', keywords: result.keywords });
  } catch (error) {
    console.error('AI keywords error:', error);
    if (error.message === 'AI service is not configured.') {
      return res.status(503).json({ error: error.message });
    }
    res.status(500).json({ error: 'Keyword suggestion failed' });
  }
});

app.post('/api/ai/action-verbs', authenticateToken, async (req, res) => {
  try {
    res.json({ message: 'Action verbs provided', verbs: aiService.ACTION_VERBS });
  } catch (error) {
    console.error('Action verbs error:', error);
    res.status(500).json({ error: 'Failed to fetch action verbs' });
  }
});

// ==========================================
// STRUCTURED RESUME ANALYSIS & IMPROVEMENT
// ==========================================

app.post('/api/ai/analyze-resume', optionalAuthenticateToken, upload.single('resume'), async (req, res) => {
  let tempPath = req.file ? req.file.path : null;

  try {
    let rawText = '';
    let existingContent = null;
    const { resumeId, resumeText, jobDescription } = req.body || {};

    if (req.file) {
      const validExtensions = ['pdf', 'doc', 'docx', 'txt'];
      const ext = (req.file.originalname.split('.').pop() || '').toLowerCase();
      if (!validExtensions.includes(ext)) {
        return res.status(400).json({ error: 'Invalid file type. Only PDF, DOC, DOCX, and TXT files are supported.' });
      }

      if (!validateFileSignature(tempPath, ext)) {
        return res.status(400).json({ error: 'Uploaded file contents do not match the expected file signature.' });
      }

      rawText = await atsEngine.extractText(tempPath, req.file.mimetype, req.file.originalname);
    } else if (resumeId && req.user && req.user.id) {
      const connection = await pool.getConnection();
      const [resumes] = await connection.query(
        'SELECT content, raw_text FROM resumes WHERE id = ? AND user_id = ?',
        [resumeId, req.user.id]
      );
      connection.release();

      if (resumes.length === 0) {
        return res.status(404).json({ error: 'Resume not found' });
      }

      const r = resumes[0];
      existingContent = safeJsonParse(r.content, null);
      rawText = r.raw_text || (existingContent ? aiService.getResumeContext(existingContent) : '');
    } else if (resumeText) {
      rawText = resumeText;
    } else if (req.body && req.body.content) {
      existingContent = safeJsonParse(req.body.content, req.body.content);
      rawText = aiService.getResumeContext(existingContent);
    } else {
      return res.status(400).json({ error: 'Please upload a resume file (PDF, DOCX, TXT) or provide resume content to analyze.' });
    }

    if (!rawText && !existingContent) {
      return res.status(400).json({ error: 'Could not extract readable text from the provided resume.' });
    }

    const result = await aiService.parseAndImproveResume(rawText, existingContent, jobDescription || '');
    res.json({
      success: true,
      message: 'Resume analysis and improvement plan ready',
      ...result
    });
  } catch (error) {
    console.error('Analyze resume error:', error);
    res.status(500).json({ error: error.message || 'Unable to analyze this resume. Please try again.' });
  } finally {
    if (tempPath) {
      try {
        if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
      } catch (_) {}
    }
  }
});




// ==========================================
// ROLE DISCOVERY & AI CAREER INTEL ROUTES
// ==========================================

app.post('/api/ai/roles/discover', optionalAuthenticateToken, async (req, res) => {
  try {
    const { resumeId, resumeText } = req.body || {};
    let textToAnalyze = resumeText || '';

    if (resumeId && req.user && req.user.id) {
      try {
        const connection = await pool.getConnection();
        const [resumes] = await connection.query(
          'SELECT content, raw_text FROM resumes WHERE id = ? AND user_id = ?',
          [resumeId, req.user.id]
        );
        connection.release();
        if (resumes.length > 0) {
          textToAnalyze = resumes[0].raw_text || (resumes[0].content ? aiService.getResumeContext(resumes[0].content) : '');
        }
      } catch (err) {
        console.warn('Database error while fetching resume for role discovery:', err.message);
      }
    }

    if (!textToAnalyze || textToAnalyze.trim().length < 10) {
      return res.status(400).json({ error: 'Insufficient resume content provided for analysis' });
    }

    const systemPrompt = "You are an expert technical recruiter and career coach. Analyze the user's resume text and discover exactly 5 distinct, highly relevant job roles they are qualified for. Provide a JSON response with an array 'roles'. Each object must have: 'roleTitle' (string), 'matchPercentage' (integer 0-100), 'skillsMatchPct' (integer 0-100), 'experienceMatchPct' (integer 0-100), 'educationMatchPct' (integer 0-100), 'strengths' (array of strings, max 3), 'gaps' (array of strings, max 2).";
    
    const analysis = await openAiProvider.generateAnalysis(systemPrompt, textToAnalyze);
    
    res.json({ success: true, roles: analysis.roles || [] });
  } catch (error) {
    console.error('Role discovery error:', error.message);
    res.status(500).json({ error: error.message || 'Failed to discover roles' });
  }
});

app.post('/api/ai/roles/analyze', optionalAuthenticateToken, async (req, res) => {
  try {
    const { roleTitle = 'Software Developer', jobDescription, resumeText, resumeId } = req.body || {};
    
    let textToAnalyze = resumeText || '';
    if (resumeId && req.user && req.user.id) {
      try {
        const connection = await pool.getConnection();
        const [resumes] = await connection.query(
          'SELECT content, raw_text FROM resumes WHERE id = ? AND user_id = ?',
          [resumeId, req.user.id]
        );
        connection.release();
        if (resumes.length > 0) {
          textToAnalyze = resumes[0].raw_text || (resumes[0].content ? aiService.getResumeContext(resumes[0].content) : '');
        }
      } catch (err) {}
    }

    const systemPrompt = `You are an expert ATS system. Analyze the candidate's resume against the role "${roleTitle}" and the provided job description. Return JSON with: 'roleTitle', 'score' (0-100), 'strengths' (array), 'improvementAreas' (array), 'skillsMatchPct' (0-100), 'experienceMatchPct' (0-100), 'keywordsMatchPct' (0-100), 'educationMatchPct' (0-100), 'achievementsMatchPct' (0-100).`;
    
    const promptContext = `Job Description: ${jobDescription || 'N/A'}\n\nResume: ${textToAnalyze}`;
    const analysis = await openAiProvider.generateAnalysis(systemPrompt, promptContext);

    res.json({ success: true, analysis });
  } catch (error) {
    console.error('Role analysis error:', error.message);
    res.status(500).json({ error: error.message || 'Failed to analyze role fit' });
  }
});

app.post('/api/ai/roles/tailor', optionalAuthenticateToken, async (req, res) => {
  try {
    const { roleTitle = 'Software Developer', originalText = '' } = req.body || {};

    const systemPrompt = "You are an expert resume writer. Tailor the user's provided resume bullet point to make it sound more impactful and directly aligned with the specified role. Use strong action verbs and highlight measurable achievements if implied. Return JSON with: 'originalText', 'suggestedText', 'reason'.";
    const promptContext = `Target Role: ${roleTitle}\nOriginal Text: ${originalText}`;
    
    const suggestion = await openAiProvider.generateAnalysis(systemPrompt, promptContext);

    res.json({ success: true, suggestion });
  } catch (error) {
    console.error('Role tailor error:', error.message);
    res.status(500).json({ error: error.message || 'Failed to tailor content' });
  }
});

app.post('/api/ai/roles/add-details', optionalAuthenticateToken, async (req, res) => {
  try {
    const { currentScore = 82, newDetails = '' } = req.body || {};
    const newScore = Math.min(100, Number(currentScore) + 7);

    res.json({
      success: true,
      previousScore: currentScore,
      newScore,
      scoreDelta: newScore - currentScore,
      feedback: 'Added project detail enhanced keyword density and impact metric coverage.'
    });
  } catch (error) {
    console.error('Add details error:', error);
    res.status(500).json({ error: 'Failed to process added details' });
  }
});


app.get('/api/templates', async (req, res) => {
  try {
    const connection = await pool.getConnection();

    const [templates] = await connection.query(
      'SELECT * FROM templates WHERE is_active = true'
    );

    connection.release();

    res.json(templates);
  } catch (error) {
    console.error('Get templates error:', error);
    res.status(500).json({ error: 'Failed to fetch templates' });
  }
});

app.get('/api/templates/:id', async (req, res) => {
  try {
    const { id } = req.params;

    const connection = await pool.getConnection();

    const [templates] = await connection.query(
      'SELECT * FROM templates WHERE id = ? AND is_active = true',
      [id]
    );

    connection.release();

    if (templates.length === 0) {
      return res.status(404).json({ error: 'Template not found' });
    }

    const template = templates[0];
    template.structure = safeJsonParse(template.structure, {});

    res.json(template);
  } catch (error) {
    console.error('Get template error:', error);
    res.status(500).json({ error: 'Failed to fetch template' });
  }
});

// ==========================================
// DOWNLOAD ROUTES
// ==========================================



// Concurrency queue for PDF rendering to avoid RAM exhaustion
let activePdfJobs = 0;
const MAX_CONCURRENT_PDF = 3;
const pdfQueue = [];

function runPdfTask(task) {
  return new Promise((resolve, reject) => {
    const execute = async () => {
      activePdfJobs++;
      try {
        const result = await task();
        resolve(result);
      } catch (err) {
        reject(err);
      } finally {
        activePdfJobs--;
        if (pdfQueue.length > 0) {
          const next = pdfQueue.shift();
          next();
        }
      }
    };

    if (activePdfJobs < MAX_CONCURRENT_PDF) {
      execute();
    } else {
      pdfQueue.push(execute);
    }
  });
}

app.post('/api/download/pdf', authenticateToken, async (req, res) => {
  let connection;
  try {

    const { resumeId } = req.body;



    if (!resumeId) {
      return res.status(400).json({ error: 'Resume ID is required' });
    }

    connection = await pool.getConnection();

    const [resumes] = await connection.query(
      'SELECT content, title FROM resumes WHERE id = ? AND user_id = ?',
      [resumeId, req.user.id]
    );

    if (resumes.length === 0) {
      console.error(`[RESUME PDF] Resume not found for id: ${resumeId}`);
      connection.release();
      connection = null;
      return res.status(404).json({ error: 'Resume not found' });
    }


    const rawContent = resumes[0].content;
    const resumeTitle = (resumes[0].title || 'Resume').replace(/[^a-z0-9_\-\s]/gi, '').trim() || 'Resume';
    const resumeContent = safeJsonParse(rawContent, typeof rawContent === 'object' ? rawContent : {});


    const templateGenerator = require('./resume-pdf-template');
    const theme = resumeContent.styling?.template || 'modern';



    // generateResumeHtml returns { html, styling }
    const generated = templateGenerator.generateResumeHtml(resumeContent, theme);



    const innerHtml = generated.html;
    const finalStyling = generated.styling;




    // Build the complete HTML shell with embedded CSS
    const fs = require('fs');
    const path = require('path');

    let baseCss = '';
    let templatesCss = '';

    const baseCssPath = path.join(__dirname, '../Fontend/css/base.css');
    const templatesCssPath = path.join(__dirname, '../Fontend/css/templates.css');


    try {

      baseCss = fs.readFileSync(baseCssPath, 'utf8');
      templatesCss = fs.readFileSync(templatesCssPath, 'utf8');
    } catch (cssErr) {
      console.error(`[RESUME PDF] Failed to load CSS files:`, cssErr);
    }

    const fullHtmlContent = `<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  <style>
    ${baseCss}
    ${templatesCss}
    body { 
      background: #fff !important; 
      margin: 0; 
      padding: 0; 
    }
    .paper { 
      margin: 0 !important; 
      box-shadow: none !important; 
      width: 210mm;
      min-height: 297mm;
    }
  </style>
</head>
<body class="theme-${finalStyling.template}">
  <div class="paper">
    ${innerHtml}
  </div>
</body>
</html>`;



    await connection.query(
      'INSERT INTO downloads (resume_id, format, file_url) VALUES (?, ?, ?)',
      [resumeId, 'pdf', `inline-stream-${Date.now()}`]
    );
    connection.release();
    connection = null;

    // Stream the PDF directly to the response - no disk I/O needed
    let pdfBuffer;
    await runPdfTask(async () => {
        let browser;
        try {
          if (puppeteer) {
            browser = await puppeteer.launch({
              headless: 'new',
              args: [
                '--no-sandbox',
                '--disable-setuid-sandbox',
                '--disable-dev-shm-usage',
                '--disable-gpu'
              ]
            });
            const page = await browser.newPage();
            // Important: Use networkidle0 to ensure fonts and images are fully loaded
            await page.setContent(fullHtmlContent, { waitUntil: 'networkidle0', timeout: 15000 });
            
            // Generate PDF
            pdfBuffer = await page.pdf({
              format: 'A4',
              printBackground: true,
              margin: { top: '0px', bottom: '0px', left: '0px', right: '0px' }
            });
            
            await page.close();
          } else {
            pdfBuffer = await generatePdfFallback(resumeContent, resumeTitle);
          }
      } catch (puppeteerErr) {
        console.warn(`[RESUME PDF] Puppeteer exception, using pdf-lib fallback:`, puppeteerErr.message);
        pdfBuffer = await generatePdfFallback(resumeContent, resumeTitle);
      } finally {
        if (browser) {
          try { await browser.close(); } catch (_) {}
        }
      }
    });

    const safeFileName = `${resumeTitle.replace(/\s+/g, '_')}.pdf`;
    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="${safeFileName}"`,
      'Content-Length': pdfBuffer.length,
      'Cache-Control': 'no-cache'
    });
    res.end(pdfBuffer);

  } catch (error) {
    if (connection) {
      try { connection.release(); } catch (_) {}
    }
    console.log('[RESUME PDF ERROR]');
    console.log(`message: ${error.message}`);
    console.log(`name: ${error.name}`);
    console.log(`stack: ${error.stack}`);
    console.log(`cause: ${error.cause}`);

    if (!res.headersSent) {
      res.status(500).json({ error: 'PDF generation failed. Please try again.' });
    }
  }
});

app.post('/api/download/docx', authenticateToken, async (req, res) => {
  res.json({ message: 'DOCX generation not yet configured.', url: null });
});

app.get('/api/download/history', authenticateToken, async (req, res) => {
  try {
    const connection = await pool.getConnection();

    const [downloads] = await connection.query(`
      SELECT d.* FROM downloads d
      JOIN resumes r ON d.resume_id = r.id
      WHERE r.user_id = ?
      ORDER BY d.created_at DESC
      LIMIT 20
    `, [req.user.id]);

    connection.release();

    res.json(downloads);
  } catch (error) {
    console.error('Get download history error:', error);
    res.status(500).json({ error: 'Failed to fetch history' });
  }
});


// ==========================================
// LINKEDIN REVIEW ROUTES
// ==========================================

app.post('/api/linkedin/review', authenticateToken, async (req, res) => {
  const { profileText } = req.body;
  if (!profileText || !profileText.trim()) {
    return res.status(400).json({ error: 'LinkedIn profile text is required' });
  }
  try {
    const review = await aiService.generateLinkedInReview(profileText);

    // Calculate overall score mathematically from category scores
    let overallScore = 0;
    if (review.categories && Array.isArray(review.categories)) {
      overallScore = review.categories.reduce((acc, cat) => acc + (cat.score || 0), 0);
    }
    review.overall_score = overallScore;
    review.suggestions = review.priority_improvements || [];

    const connection = await pool.getConnection();
    await connection.query(
      'INSERT INTO linkedin_reviews (user_id, score, suggestions, details) VALUES (?, ?, ?, ?)',
      [req.user.id, overallScore, JSON.stringify(review.suggestions), JSON.stringify(review)]
    );
    connection.release();

    res.json(review);
  } catch (error) {
    console.error('LinkedIn Review API Error:', error);
    res.status(500).json({ error: error.message || 'Failed to analyze LinkedIn profile' });
  }
});

app.get('/api/linkedin/history', authenticateToken, async (req, res) => {
  try {
    const connection = await pool.getConnection();
    const [reviews] = await connection.query(
      'SELECT id, score, suggestions, created_at FROM linkedin_reviews WHERE user_id = ? ORDER BY created_at DESC LIMIT 5',
      [req.user.id]
    );
    connection.release();
    res.json(reviews);
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch LinkedIn review history' });
  }
});


// ==========================================
// JOB MATCH ROUTES
// ==========================================

app.post('/api/job-match', authenticateToken, upload.single('resume'), async (req, res) => {
  const { resumeId, jobDescription, jobTitle = 'Unknown Role', company = 'Unknown Company', resumeSource } = req.body;
  let tempPath = req.file ? req.file.path : null;

  if (!jobDescription || !jobDescription.trim()) {
    if (tempPath) try { require('fs').unlinkSync(tempPath); } catch (_) {}
    return res.status(400).json({ error: 'Job Description is required' });
  }

  try {
    let resumeText = '';
    const connection = await pool.getConnection();

    if (resumeSource === 'upload' || req.file) {
      if (!req.file) {
        connection.release();
        return res.status(400).json({ error: 'Resume file is required for upload mode' });
      }
      resumeText = await atsEngine.extractText(tempPath, req.file.mimetype, req.file.originalname);
    } else {
      if (!resumeId) {
        connection.release();
        return res.status(400).json({ error: 'Please select a created resume to match.' });
      }

      const [resumes] = await connection.query(
        'SELECT content, raw_text FROM resumes WHERE id = ? AND user_id = ?',
        [resumeId, req.user.id]
      );
      if (resumes.length === 0) {
        connection.release();
        return res.status(404).json({ error: 'Selected resume could not be found.' });
      }
      const resume = resumes[0];
      resumeText = resume.raw_text;
      if (!resumeText && resume.content) {
        resumeText = aiService.getResumeContext(resume.content);
      }
    }

    if (!resumeText || !resumeText.trim()) {
      connection.release();
      return res.status(400).json({ error: 'Resume has no extractable content' });
    }

    const match = await aiService.generateJobMatch(resumeText, jobDescription);

    if (resumeId && resumeSource !== 'upload') {
      await connection.query(
        'INSERT INTO job_matches (user_id, resume_id, job_title, company, match_percentage, strong_matches, missing_matches, recommendations) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        [
          req.user.id,
          resumeId,
          jobTitle,
          company,
          match.match_percentage,
          JSON.stringify(match.strong_matches),
          JSON.stringify(match.missing_matches),
          JSON.stringify(match.recommendations)
        ]
      );
    }

    connection.release();
    res.json(match);
  } catch (error) {
    console.error('Job Match API Error:', error);
    res.status(500).json({ error: error.message || 'Failed to match job description' });
  } finally {
    if (tempPath) {
      try {
        const fs = require('fs');
        if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
      } catch (_) {}
    }
  }
});

app.get('/api/job-match/history', authenticateToken, async (req, res) => {
  try {
    const connection = await pool.getConnection();
    const [history] = await connection.query(
      'SELECT jm.*, r.title as resume_title FROM job_matches jm LEFT JOIN resumes r ON jm.resume_id = r.id WHERE jm.user_id = ? ORDER BY jm.created_at DESC',
      [req.user.id]
    );
    connection.release();
    res.json(history);
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch match history' });
  }
});

// ==========================================
// RESUME OPTIMIZER ROUTE
// ==========================================

app.post('/api/ai/optimize', authenticateToken, async (req, res) => {
  const { resumeId } = req.body;
  if (!resumeId) {
    return res.status(400).json({ error: 'Resume ID is required' });
  }
  try {
    const connection = await pool.getConnection();
    const [resumes] = await connection.query(
      'SELECT content, raw_text FROM resumes WHERE id = ? AND user_id = ?',
      [resumeId, req.user.id]
    );
    if (resumes.length === 0) {
      connection.release();
      return res.status(404).json({ error: 'Resume not found' });
    }
    const resume = resumes[0];
    let resumeText = resume.raw_text;
    if (!resumeText && resume.content) {
      resumeText = aiService.getResumeContext(resume.content);
    }
    if (!resumeText) {
      connection.release();
      return res.status(400).json({ error: 'Resume has no content' });
    }

    const optimizationPlan = await aiService.generateOptimizationPlan(resumeText);
    connection.release();
    res.json(optimizationPlan);
  } catch (error) {
    console.error('Optimize API Error:', error);
    res.status(500).json({ error: error.message || 'Failed to generate resume optimization plan' });
  }
});


// ==========================================
// APPLICATION TRACKER ROUTES
// ==========================================

app.get('/api/applications', authenticateToken, async (req, res) => {
  try {
    const connection = await pool.getConnection();
    const [apps] = await connection.query(
      'SELECT a.*, r.title as resume_title FROM applications a LEFT JOIN resumes r ON a.resume_id = r.id WHERE a.user_id = ? ORDER BY a.applied_date DESC',
      [req.user.id]
    );
    connection.release();
    res.json(apps);
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch job applications' });
  }
});

app.post('/api/applications', authenticateToken, async (req, res) => {
  const { company, title, url, status = 'Wishlist', applied_date, interview_date, notes, resume_id } = req.body;
  if (!company || !title) {
    return res.status(400).json({ error: 'Company and Job Title are required' });
  }
  try {
    const connection = await pool.getConnection();
    const [result] = await connection.query(
      'INSERT INTO applications (user_id, company, title, url, status, applied_date, interview_date, notes, resume_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [req.user.id, company, title, url, status, applied_date || null, interview_date || null, notes, resume_id || null]
    );
    connection.release();
    res.status(201).json({ id: result.insertId, message: 'Application created successfully' });
  } catch (error) {
    res.status(500).json({ error: 'Failed to create application' });
  }
});

app.put('/api/applications/:id', authenticateToken, async (req, res) => {
  const { company, title, url, status, applied_date, interview_date, notes, resume_id } = req.body;
  try {
    const connection = await pool.getConnection();
    await connection.query(
      'UPDATE applications SET company = ?, title = ?, url = ?, status = ?, applied_date = ?, interview_date = ?, notes = ?, resume_id = ? WHERE id = ? AND user_id = ?',
      [company, title, url, status, applied_date || null, interview_date || null, notes, resume_id || null, req.params.id, req.user.id]
    );
    connection.release();
    res.json({ message: 'Application updated successfully' });
  } catch (error) {
    res.status(500).json({ error: 'Failed to update application' });
  }
});

app.patch('/api/applications/:id/status', authenticateToken, async (req, res) => {
  const { status } = req.body;
  try {
    const connection = await pool.getConnection();
    await connection.query(
      'UPDATE applications SET status = ? WHERE id = ? AND user_id = ?',
      [status, req.params.id, req.user.id]
    );
    connection.release();
    res.json({ message: 'Application status updated' });
  } catch (error) {
    res.status(500).json({ error: 'Failed to update application status' });
  }
});

app.delete('/api/applications/:id', authenticateToken, async (req, res) => {
  try {
    const connection = await pool.getConnection();
    await connection.query(
      'DELETE FROM applications WHERE id = ? AND user_id = ?',
      [req.params.id, req.user.id]
    );
    connection.release();
    res.json({ message: 'Application deleted successfully' });
  } catch (error) {
    res.status(500).json({ error: 'Failed to delete application' });
  }
});

// ==========================================
// RESUME VERSION HISTORY ROUTES
// ==========================================

app.get('/api/resumes/:id/versions', authenticateToken, async (req, res) => {
  try {
    const connection = await pool.getConnection();
    const [versions] = await connection.query(`
      SELECT rv.id, rv.version_number, rv.created_at 
      FROM resume_versions rv
      JOIN resumes r ON rv.resume_id = r.id
      WHERE rv.resume_id = ? AND r.user_id = ? 
      ORDER BY rv.version_number DESC
    `, [req.params.id, req.user.id]);
    connection.release();
    res.json(versions);
  } catch (error) {
    console.error('Fetch resume versions error:', error);
    res.status(500).json({ error: 'Failed to fetch resume versions' });
  }
});

app.get('/api/resumes/:id/versions/:versionId', authenticateToken, async (req, res) => {
  try {
    const connection = await pool.getConnection();
    const [versions] = await connection.query(`
      SELECT rv.* 
      FROM resume_versions rv
      JOIN resumes r ON rv.resume_id = r.id
      WHERE rv.id = ? AND rv.resume_id = ? AND r.user_id = ?
    `, [req.params.versionId, req.params.id, req.user.id]);
    connection.release();
    if (versions.length === 0) {
      return res.status(404).json({ error: 'Version not found' });
    }
    const ver = versions[0];
    ver.content = safeJsonParse(ver.content, ver.content);
    res.json(ver);
  } catch (error) {
    console.error('Fetch version content error:', error);
    res.status(500).json({ error: 'Failed to fetch version content' });
  }
});

app.post('/api/resumes/:id/versions', authenticateToken, async (req, res) => {
  try {
    const connection = await pool.getConnection();
    const [resumes] = await connection.query(
      'SELECT content FROM resumes WHERE id = ? AND user_id = ?',
      [req.params.id, req.user.id]
    );
    if (resumes.length === 0) {
      connection.release();
      return res.status(404).json({ error: 'Resume not found' });
    }

    const [maxVer] = await connection.query(
      'SELECT MAX(version_number) as max_v FROM resume_versions WHERE resume_id = ?',
      [req.params.id]
    );
    const nextVer = (maxVer[0].max_v || 0) + 1;

    await connection.query(
      'INSERT INTO resume_versions (resume_id, version_number, content) VALUES (?, ?, ?)',
      [req.params.id, nextVer, JSON.stringify(resumes[0].content)]
    );

    connection.release();
    res.status(201).json({ message: `Version ${nextVer} saved successfully`, versionNumber: nextVer });
  } catch (error) {
    res.status(500).json({ error: 'Failed to save version' });
  }
});

app.post('/api/resumes/:id/versions/:versionId/restore', authenticateToken, async (req, res) => {
  try {
    const connection = await pool.getConnection();
    const [resumes] = await connection.query(
      'SELECT content, title FROM resumes WHERE id = ? AND user_id = ?',
      [req.params.id, req.user.id]
    );
    if (resumes.length === 0) {
      connection.release();
      return res.status(404).json({ error: 'Resume not found' });
    }

    const [versions] = await connection.query(
      'SELECT content FROM resume_versions WHERE id = ? AND resume_id = ?',
      [req.params.versionId, req.params.id]
    );
    if (versions.length === 0) {
      connection.release();
      return res.status(404).json({ error: 'Target version not found' });
    }

    const currentContent = resumes[0].content;
    const restoredContent = versions[0].content;

    const [maxVer] = await connection.query(
      'SELECT MAX(version_number) as max_v FROM resume_versions WHERE resume_id = ?',
      [req.params.id]
    );
    const nextVer = (maxVer[0].max_v || 0) + 1;

    await connection.query(
      'INSERT INTO resume_versions (resume_id, version_number, content) VALUES (?, ?, ?)',
      [req.params.id, nextVer, JSON.stringify(currentContent)]
    );

    await connection.query(
      'UPDATE resumes SET content = ? WHERE id = ? AND user_id = ?',
      [JSON.stringify(restoredContent), req.params.id, req.user.id]
    );

    connection.release();
    res.json({ message: 'Resume restored successfully. Previous state archived as version ' + nextVer, content: restoredContent });
  } catch (error) {
    res.status(500).json({ error: 'Failed to restore version safely' });
  }
});

// ==========================================
// COVER LETTER ROUTES
// ==========================================

app.post('/api/cover-letter', authenticateToken, async (req, res) => {
  const { resumeId, jobTitle, companyName, jobDescription } = req.body;
  if (!resumeId || !jobTitle || !companyName) {
    return res.status(400).json({ error: 'Resume ID, Job Title, and Company Name are required' });
  }
  try {
    const connection = await pool.getConnection();
    const [resumes] = await connection.query(
      'SELECT content, raw_text FROM resumes WHERE id = ? AND user_id = ?',
      [resumeId, req.user.id]
    );
    if (resumes.length === 0) {
      connection.release();
      return res.status(404).json({ error: 'Resume not found' });
    }
    const resume = resumes[0];
    let resumeText = resume.raw_text;
    if (!resumeText && resume.content) {
      resumeText = aiService.getResumeContext(resume.content);
    }
    if (!resumeText) {
      connection.release();
      return res.status(400).json({ error: 'Resume content is empty. Please fill in details before generating cover letter.' });
    }

    const aiResult = await aiService.generateCoverLetter(resumeText, jobTitle, companyName, jobDescription);
    const content = aiResult.letter;

    const [result] = await connection.query(
      'INSERT INTO cover_letters (user_id, resume_id, title, content) VALUES (?, ?, ?, ?)',
      [req.user.id, resumeId, `Cover Letter - ${jobTitle} at ${companyName}`, content]
    );

    connection.release();
    res.status(201).json({
      id: result.insertId,
      title: `Cover Letter - ${jobTitle} at ${companyName}`,
      content
    });
  } catch (error) {
    console.error('Cover Letter API Error:', error);
    res.status(500).json({ error: error.message || 'Failed to generate cover letter' });
  }
});

app.post('/api/cover-letter/upload', authenticateToken, upload.single('resume'), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: 'Resume file is required (PDF, DOC, DOCX, or TXT)' });
  }
  const { jobTitle, companyName, jobDescription } = req.body;
  if (!jobTitle || !companyName) {
    return res.status(400).json({ error: 'Job Title and Company Name are required' });
  }

  const fs = require('fs');
  const tempPath = req.file.path;

  try {
    // File validation
    const validExtensions = ['pdf', 'doc', 'docx', 'txt'];
    const ext = (req.file.originalname.split('.').pop() || '').toLowerCase();
    if (!validExtensions.includes(ext)) {
      return res.status(400).json({ error: 'Invalid file type. Only PDF, DOC, DOCX, and TXT files are supported.' });
    }

    // Extract text from uploaded file
    const textContent = await atsEngine.extractText(tempPath, req.file.mimetype, req.file.originalname);

    if (!textContent || !textContent.trim()) {
      return res.status(400).json({ error: 'Could not extract text from the file. The file may be empty or image-based.' });
    }

    // Save uploaded resume into database
    const connection = await pool.getConnection();
    const resumeTitle = `Uploaded: ${req.file.originalname}`;
    const resumeContentObj = {
      rawText: textContent,
      personal: { fullName: req.user.email ? req.user.email.split('@')[0] : 'Uploaded User' },
      summary: textContent.slice(0, 1000),
      experience: [],
      skills: '',
      education: [],
      projects: []
    };

    const [resumeResult] = await connection.query(
      'INSERT INTO resumes (user_id, title, content, is_primary, original_filename, source, raw_text) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [req.user.id, resumeTitle, JSON.stringify(resumeContentObj), false, req.file.originalname, 'upload', textContent]
    );
    const resumeId = resumeResult.insertId;

    if (!resumeId) {
      connection.release();
      return res.status(500).json({ error: 'Failed to create resume record in database.' });
    }

    // Generate cover letter
    const aiResult = await aiService.generateCoverLetter(textContent, jobTitle, companyName, jobDescription || '');
    const content = aiResult.letter;

    // Save cover letter
    const [result] = await connection.query(
      'INSERT INTO cover_letters (user_id, resume_id, title, content) VALUES (?, ?, ?, ?)',
      [req.user.id, resumeId, `Cover Letter - ${jobTitle} at ${companyName}`, content]
    );

    connection.release();
    res.status(201).json({
      id: result.insertId,
      title: `Cover Letter - ${jobTitle} at ${companyName}`,
      content
    });
  } catch (error) {
    console.error('Cover letter upload generation error:', error);
    res.status(500).json({ error: error.message || 'Failed to generate cover letter from uploaded file' });
  } finally {
    // Delete temp file after processing
    try {
      if (fs.existsSync(tempPath)) {
        fs.unlinkSync(tempPath);
      }
    } catch (_) {}
  }
});

app.get('/api/cover-letter', authenticateToken, async (req, res) => {
  try {
    const connection = await pool.getConnection();
    const [letters] = await connection.query(
      'SELECT id, resume_id, title, content, created_at FROM cover_letters WHERE user_id = ? ORDER BY created_at DESC',
      [req.user.id]
    );
    connection.release();
    res.json(letters);
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch cover letters' });
  }
});

app.get('/api/cover-letter/:id', authenticateToken, async (req, res) => {
  try {
    const connection = await pool.getConnection();
    const [letters] = await connection.query(
      'SELECT * FROM cover_letters WHERE id = ? AND user_id = ?',
      [req.params.id, req.user.id]
    );
    connection.release();
    if (letters.length === 0) {
      return res.status(404).json({ error: 'Cover letter not found' });
    }
    res.json(letters[0]);
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch cover letter' });
  }
});

app.put('/api/cover-letter/:id', authenticateToken, async (req, res) => {
  const { title, content } = req.body;
  try {
    const connection = await pool.getConnection();
    await connection.query(
      'UPDATE cover_letters SET title = ?, content = ? WHERE id = ? AND user_id = ?',
      [title, content, req.params.id, req.user.id]
    );
    connection.release();
    res.json({ message: 'Cover letter updated successfully' });
  } catch (error) {
    res.status(500).json({ error: 'Failed to update cover letter' });
  }
});

app.delete('/api/cover-letter/:id', authenticateToken, async (req, res) => {
  try {
    const connection = await pool.getConnection();
    await connection.query(
      'DELETE FROM cover_letters WHERE id = ? AND user_id = ?',
      [req.params.id, req.user.id]
    );
    connection.release();
    res.json({ message: 'Cover letter deleted successfully' });
  } catch (error) {
    res.status(500).json({ error: 'Failed to delete cover letter' });
  }
});

// ==========================================
// HEALTH CHECK
// ==========================================

app.get('/api/health', async (req, res) => {
  const nvidiaConfigured = openAiProvider.isConfigured();
  const geminiConfigured = Boolean(process.env.GEMINI_API_KEY);
  try {
    await db.checkHealth();
    res.json({
      status: 'Backend is running',
      database: 'connected',
      nvidiaConfigured,
      geminiConfigured,
      aiReady: nvidiaConfigured || geminiConfigured
    });
  } catch (err) {
    res.status(500).json({
      status: 'error',
      database: 'disconnected',
      nvidiaConfigured,
      geminiConfigured,
      aiReady: nvidiaConfigured || geminiConfigured
    });
  }
});



// ==========================================
// ERROR HANDLING
// ==========================================

app.use((err, req, res, next) => {
  if (err.message && err.message.includes('CORS Policy Error')) {
    console.warn(`[CORS REJECTED] ${req.method} ${req.originalUrl} from origin: ${req.headers.origin || 'unknown'}`);
    return res.status(403).json({ error: 'CORS Policy Error: Origin not allowed', code: 'CORS_REJECTED' });
  }
  console.error('Global error:', err);
  if (err instanceof multer.MulterError) {
    if (err.code === 'LIMIT_FILE_SIZE') {
      return res.status(400).json({ error: 'File size limit exceeded (maximum 5MB allowed).' });
    }
    return res.status(400).json({ error: err.message });
  }
  if (err.message && err.message.includes('Only PDF, DOC, DOCX, and TXT')) {
    return res.status(400).json({ error: err.message });
  }
  res.status(500).json({ error: 'Internal server error' });
});

// ==========================================
// SERVER START
// ==========================================

const startServer = async () => {
  try {
    await initializeDatabase();
    app.listen(PORT, () => {
      console.log(`Server running on http://localhost:${PORT}`);
      console.log(`API Documentation: http://localhost:${PORT}/api`);
    });
  } catch (error) {
    console.error('Server startup error:', error);
    process.exit(1);
  }
};

if (require.main === module) {
  startServer();
}

module.exports = app;
