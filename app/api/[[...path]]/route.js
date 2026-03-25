import { NextResponse } from 'next/server';
import { MongoClient } from 'mongodb';
import { v4 as uuidv4 } from 'uuid';
import crypto from 'crypto';
import fs from 'fs/promises';
import path from 'path';
import nodemailer from 'nodemailer';

// ============ SECURITY LAYER ============

// Extract real client IP
function getClientIP(request) {
  const cf = request.headers.get('cf-connecting-ip');
  const real = request.headers.get('x-real-ip');
  const forwarded = request.headers.get('x-forwarded-for');
  return cf || real || (forwarded ? forwarded.split(',')[0].trim() : '127.0.0.1');
}

// Per-endpoint rate limiter
const rateLimitMap = new Map();
function rateLimit(ip, endpoint = 'global', limit = 120, windowMs = 60000) {
  const key = `${ip}:${endpoint}`;
  const now = Date.now();
  const record = rateLimitMap.get(key) || { count: 0, resetAt: now + windowMs };
  if (now > record.resetAt) { record.count = 0; record.resetAt = now + windowMs; }
  record.count++;
  rateLimitMap.set(key, record);
  // Cleanup old entries periodically
  if (rateLimitMap.size > 20000) {
    for (const [k, v] of rateLimitMap) { if (now > v.resetAt) rateLimitMap.delete(k); }
  }
  return record.count <= limit;
}

// Brute force protection for login
const bruteForceMap = new Map();
function isBruteForceLocked(key) {
  const entry = bruteForceMap.get(key);
  if (!entry) return false;
  if (Date.now() < entry.lockedUntil) return true;
  bruteForceMap.delete(key);
  return false;
}
function recordFailedLogin(key) {
  const entry = bruteForceMap.get(key) || { count: 0, lockedUntil: 0 };
  entry.count++;
  if (entry.count >= 5) {
    entry.lockedUntil = Date.now() + 15 * 60 * 1000; // 15 min lockout
    entry.count = 0;
    console.warn(`[SECURITY] Brute force detected for ${key}, locked for 15 min`);
  }
  bruteForceMap.set(key, entry);
}
function clearBruteForce(key) { bruteForceMap.delete(key); }

// Detect MongoDB operator injection
function hasMongoBInjection(obj, depth = 0) {
  if (depth > 4 || typeof obj !== 'object' || obj === null) return false;
  for (const key of Object.keys(obj)) {
    if (key.startsWith('$') || key.includes('.')) return true;
    if (typeof obj[key] === 'object' && hasMongoBInjection(obj[key], depth + 1)) return true;
  }
  return false;
}

// Sanitize string input
function sanitizeStr(val, maxLen = 500) {
  if (val === null || val === undefined) return '';
  return String(val)
    .replace(/<script[\s\S]*?>[\s\S]*?<\/script>/gi, '')
    .replace(/<[^>]+>/g, '')
    .replace(/javascript:/gi, '')
    .trim()
    .slice(0, maxLen);
}

// Validate UUID format
function isValidUUID(str) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(str || ''));
}


// ============ EMAIL ============
let transporter = null;
function getMailer() {
  if (transporter) return transporter;
  if (!process.env.SMTP_USER || process.env.SMTP_USER === 'your_email@gmail.com') return null;
  transporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST || 'smtp.gmail.com',
    port: parseInt(process.env.SMTP_PORT || '587'),
    secure: false,
    auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
  });
  return transporter;
}

async function sendMail(to, subject, html) {
  const mailer = getMailer();
  if (!mailer) { console.log('Mail not configured, skipping:', subject); return false; }
  try {
    await mailer.sendMail({
      from: `"FAST STORE" <${process.env.SMTP_FROM || process.env.SMTP_USER}>`,
      to, subject, html,
    });
    return true;
  } catch (e) { console.error('Email error:', e.message); return false; }
}

function orderEmailHtml(order, settings) {
  const logo = settings?.logo ? `<img src="${process.env.NEXT_PUBLIC_BASE_URL}${settings.logo}" alt="Logo" style="height:50px;margin-bottom:16px;" />` : '';
  const siteName = settings?.siteName || 'FAST STORE';
  const baseUrl = process.env.NEXT_PUBLIC_BASE_URL || '';
  const itemsHtml = order.items.map(item => {
    const codesHtml = item.deliveredCodes?.length > 0
      ? item.deliveredCodes.map(c => `<div style="background:#1a1a2e;padding:8px 12px;border-radius:6px;margin:4px 0;font-family:monospace;color:#22d3ee;font-size:14px;">${c}</div>`).join('')
      : item.pendingCount > 0 ? `<div style="color:#f59e0b;padding:8px;">⏳ ${item.pendingCount} كود بانتظار التسليم</div>` : '';
    return `<tr><td style="padding:12px;border-bottom:1px solid #2d2d44;">${item.productName}</td><td style="padding:12px;border-bottom:1px solid #2d2d44;text-align:center;">${item.quantity}</td><td style="padding:12px;border-bottom:1px solid #2d2d44;text-align:left;">$${item.price?.toFixed(2)}</td></tr>${codesHtml ? `<tr><td colspan="3" style="padding:8px 12px;">${codesHtml}</td></tr>` : ''}`;
  }).join('');

  return `<!DOCTYPE html><html dir="rtl"><head><meta charset="UTF-8"></head><body style="margin:0;padding:0;background:#09090b;font-family:'Segoe UI',Tahoma,sans-serif;">
<div style="max-width:600px;margin:0 auto;background:#0f0f23;border:1px solid rgba(139,92,246,0.2);border-radius:12px;overflow:hidden;">
<div style="background:linear-gradient(135deg,#1a1a2e,#16213e);padding:30px;text-align:center;border-bottom:2px solid rgba(139,92,246,0.3);">
${logo}<h1 style="color:#fff;margin:0;font-size:24px;text-shadow:0 0 10px rgba(139,92,246,0.5);">${siteName}</h1>
<p style="color:#8b5cf6;margin:8px 0 0;font-size:14px;">تأكيد الطلب</p></div>
<div style="padding:24px;">
<div style="background:#1a1a2e;border-radius:8px;padding:16px;margin-bottom:20px;">
<p style="color:#a0a0b0;margin:0 0 8px;">رقم الطلب: <span style="color:#8b5cf6;font-weight:bold;">#${order.id?.slice(0,8)}</span></p>
<p style="color:#a0a0b0;margin:0;">التاريخ: <span style="color:#fff;">${new Date(order.createdAt).toLocaleString('ar')}</span></p></div>
<table style="width:100%;border-collapse:collapse;color:#e2e8f0;margin-bottom:20px;">
<thead><tr style="background:#1a1a2e;"><th style="padding:12px;text-align:right;color:#8b5cf6;">المنتج</th><th style="padding:12px;text-align:center;color:#8b5cf6;">الكمية</th><th style="padding:12px;text-align:left;color:#8b5cf6;">السعر</th></tr></thead>
<tbody>${itemsHtml}</tbody></table>
${order.discountCode ? `<p style="color:#22c55e;margin-bottom:8px;">كود الخصم: ${order.discountCode} (-$${order.discountAmount?.toFixed(2)})</p>` : ''}
<div style="background:linear-gradient(135deg,rgba(139,92,246,0.1),rgba(34,211,238,0.1));border:1px solid rgba(139,92,246,0.3);border-radius:8px;padding:16px;text-align:center;margin-bottom:20px;">
<p style="color:#a0a0b0;margin:0 0 4px;">الإجمالي</p>
<p style="color:#8b5cf6;font-size:28px;font-weight:900;margin:0;">$${order.total?.toFixed(2)}</p></div>
<div style="text-align:center;">
<a href="${baseUrl}" style="display:inline-block;background:#8b5cf6;color:#fff;padding:12px 32px;border-radius:8px;text-decoration:none;font-weight:bold;font-size:16px;">عرض الطلب</a></div></div>
<div style="background:#0a0a15;padding:16px;text-align:center;color:#666;font-size:12px;">
<p style="margin:0;">${siteName} - جميع الحقوق محفوظة &copy; ${new Date().getFullYear()}</p></div></div></body></html>`;
}

function resetEmailHtml(resetUrl, settings) {
  const siteName = settings?.siteName || 'FAST STORE';
  return `<!DOCTYPE html><html dir="rtl"><head><meta charset="UTF-8"></head><body style="margin:0;padding:0;background:#09090b;font-family:'Segoe UI',Tahoma,sans-serif;">
<div style="max-width:500px;margin:0 auto;background:#0f0f23;border:1px solid rgba(139,92,246,0.2);border-radius:12px;overflow:hidden;">
<div style="background:linear-gradient(135deg,#1a1a2e,#16213e);padding:30px;text-align:center;">
<h1 style="color:#fff;margin:0;font-size:22px;">${siteName}</h1></div>
<div style="padding:30px;text-align:center;">
<h2 style="color:#e2e8f0;margin-bottom:16px;">إعادة تعيين كلمة المرور</h2>
<p style="color:#a0a0b0;margin-bottom:24px;">اضغط على الزر أدناه لإعادة تعيين كلمة المرور. الرابط صالح لمدة ساعة واحدة.</p>
<a href="${resetUrl}" style="display:inline-block;background:#8b5cf6;color:#fff;padding:14px 40px;border-radius:8px;text-decoration:none;font-weight:bold;">إعادة تعيين كلمة المرور</a>
<p style="color:#666;font-size:12px;margin-top:20px;">إذا لم تطلب إعادة تعيين كلمة المرور، تجاهل هذه الرسالة.</p></div></div></body></html>`;
}

// ============ PENDING PAYMENTS (in-memory, NOT in DB) ============
// Stores validated cart data temporarily between init-payment and capture-order
const pendingPayments = new Map();
// Cleanup expired entries every 5 minutes (TTL: 30 minutes)
setInterval(() => {
  const now = Date.now();
  for (const [key, val] of pendingPayments) {
    if (now - val.createdAt > 30 * 60 * 1000) pendingPayments.delete(key);
  }
}, 5 * 60 * 1000);

// ============ EXCHANGE RATES CACHE ============
let cachedRates = null;
let ratesCacheTime = 0;

async function getExchangeRates() {
  const now = Date.now();
  if (cachedRates && (now - ratesCacheTime) < 3600000) return cachedRates;
  try {
    const key = process.env.EXCHANGE_RATE_API_KEY;
    if (!key) return { USD:1, SAR:3.75, KWD:0.31, AED:3.67, BHD:0.376, QAR:3.64, OMR:0.385 };
    const response = await fetch(`https://v6.exchangerate-api.com/v6/${key}/latest/USD`);
    const data = await response.json();
    if (data.result === 'success') { cachedRates = data.conversion_rates; ratesCacheTime = now; return cachedRates; }
  } catch (e) { console.error('Exchange rate error:', e); }
  return cachedRates || { USD:1, SAR:3.75, KWD:0.31, AED:3.67, BHD:0.376, QAR:3.64, OMR:0.385 };
}

// ============ DATABASE ============
let cachedClient = null;
let cachedDb = null;

async function getDb() {
  if (cachedDb) return cachedDb;
  const client = new MongoClient(process.env.MONGO_URL);
  await client.connect();
  cachedDb = client.db(process.env.DB_NAME || 'fast_store');
  cachedClient = client;
  try {
    await cachedDb.collection('users').createIndex({ email: 1 }, { unique: true });
    await cachedDb.collection('sessions').createIndex({ token: 1 });
    await cachedDb.collection('codes').createIndex({ productId: 1, status: 1 });
    await cachedDb.collection('products').createIndex({ categoryId: 1 });
    await cachedDb.collection('orders').createIndex({ userId: 1 });
    await cachedDb.collection('password_resets').createIndex({ token: 1 });
    await cachedDb.collection('password_resets').createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
  } catch (e) {}
  return cachedDb;
}

// ============ HELPERS ============

// Send Discord Webhook Notification
async function sendDiscordNotification(order) {
  const webhookUrl = process.env.DISCORD_WEBHOOK_URL;
  if (!webhookUrl || webhookUrl === 'your_discord_webhook_url_here') {
    console.log('Discord webhook not configured');
    return;
  }

  try {
    const timestamp = new Date().toISOString();
    const orderStatus = order.status === 'completed' ? '✅ مكتمل' : 
                       order.status === 'pending_delivery' ? '⏳ بانتظار التسليم' : 
                       '📦 تم التسليم';
    
    const paymentMethod = order.paymentMethod === 'free' ? '🎁 مجاني (100% خصم)' : 
                         order.paymentMethod === 'paypal' ? '💳 PayPal' : 
                         '💰 مباشر';
    
    const products = order.items.map(item => 
      `**${item.productName}**\n└ الكمية: ${item.quantity}\n└ السعر: $${item.price.toFixed(2)}`
    ).join('\n\n');

    const embed = {
      title: '🛒 طلب جديد في المتجر',
      description: `تم إنشاء طلب جديد #${order.id.slice(0, 8)}`,
      color: order.paymentMethod === 'free' ? 0x10b981 : // Green for free
             order.status === 'completed' ? 0x8b5cf6 : // Purple for completed
             0xf59e0b, // Orange for pending
      fields: [
        {
          name: '🔢 رقم الطلب',
          value: `\`${order.id.slice(0, 8)}\``,
          inline: true
        },
        {
          name: '💰 المبلغ المدفوع',
          value: order.total === 0 ? '**مجاني** 🎉' : `**$${order.total.toFixed(2)}**`,
          inline: true
        },
        {
          name: '💳 طريقة الدفع',
          value: paymentMethod,
          inline: true
        },
        {
          name: '📊 الحالة',
          value: orderStatus,
          inline: true
        },
        {
          name: '📅 التاريخ',
          value: new Date(order.createdAt).toLocaleString('ar-SA', { 
            timeZone: 'Asia/Riyadh',
            year: 'numeric',
            month: 'long',
            day: 'numeric',
            hour: '2-digit',
            minute: '2-digit'
          }),
          inline: true
        },
        {
          name: '📦 عدد المنتجات',
          value: `${order.items.length} منتج`,
          inline: true
        },
        {
          name: '🛍️ المنتجات',
          value: products,
          inline: false
        },
        {
          name: '👤 معلومات العميل',
          value: `**الاسم:** ${order.userName}\n**البريد:** ${order.userEmail}\n**الجوال:** ${order.countryCode || ''} ${order.whatsAppNumber || order.phone || 'غير متوفر'}`,
          inline: false
        }
      ],
      footer: {
        text: 'FAST STORE | نظام إدارة الطلبات',
        icon_url: 'https://em-content.zobj.net/thumbs/120/apple/354/shopping-cart_1f6d2.png'
      },
      timestamp: timestamp
    };

    await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'FAST STORE',
        avatar_url: 'https://em-content.zobj.net/thumbs/120/apple/354/shopping-cart_1f6d2.png',
        embeds: [embed]
      })
    });
    
    console.log('Discord notification sent for order:', order.id.slice(0, 8));
  } catch (error) {
    console.error('Discord webhook error:', error);
  }
}

// ============ HELPERS ============
function hashPw(p) { return crypto.createHash('sha256').update(p + (process.env.AUTH_SECRET || 'salt')).digest('hex'); }
function res(data, status = 200) { return NextResponse.json(data, { status }); }

async function getUser(request, db) {
  const auth = request.headers.get('authorization');
  if (!auth?.startsWith('Bearer ')) return null;
  const token = auth.split(' ')[1];
  if (!token || token.length < 10) return null;
  const session = await db.collection('sessions').findOne({ token });
  if (!session) return null;
  // Session expiry: 30 days
  if (session.createdAt && (Date.now() - new Date(session.createdAt).getTime()) > 30 * 24 * 60 * 60 * 1000) {
    await db.collection('sessions').deleteOne({ token });
    return null;
  }
  const user = await db.collection('users').findOne({ id: session.userId });
  if (user?.banned) return null;
  return user;
}

// ============ AUTH ============
async function handleAuth(path, method, request, db) {
  const action = path[0];

  if (action === 'check-admin' && method === 'GET') {
    const admin = await db.collection('users').findOne({ role: 'admin' });
    return res({ hasAdmin: !!admin });
  }

  if (action === 'setup-admin' && method === 'POST') {
    const clientIP = getClientIP(request);
    // Heavy rate limit: max 2 attempts per hour
    if (!rateLimit(clientIP, 'setup-admin', 2, 3600000)) {
      return res({ error: 'محاولات كثيرة جداً' }, 429);
    }
    const existing = await db.collection('users').findOne({ role: 'admin' });
    if (existing) return res({ error: 'يوجد مدير بالفعل' }, 400);
    const body = await request.json();
    if (!body.email || !body.password || !body.name) return res({ error: 'جميع الحقول مطلوبة' }, 400);
    const email = sanitizeStr(body.email, 200).toLowerCase();
    const name = sanitizeStr(body.name, 100);
    const password = String(body.password || '').slice(0, 200);
    if (password.length < 8) return res({ error: 'كلمة المرور يجب أن تكون 8 أحرف على الأقل' }, 400);
    const user = { id: uuidv4(), email, name, password: hashPw(password), role: 'admin', isProtectedAdmin: true, banned: false, phone: '', countryCode: '', createdAt: new Date() };
    await db.collection('users').insertOne(user);
    const token = uuidv4();
    await db.collection('sessions').insertOne({ token, userId: user.id, createdAt: new Date() });
    const { password: _, ...safeUser } = user;
    return res({ user: safeUser, token });
  }

  // DISABLED: Email/password register - login is Google-only
  if (action === 'register' && method === 'POST') {
    return res({ error: 'التسجيل متاح فقط عبر Google' }, 403);
  }

  // DISABLED: Email/password login - login is Google-only (except admin)
  if (action === 'login' && method === 'POST') {
    const clientIP = getClientIP(request);
    if (!rateLimit(clientIP, 'login', 5, 60000)) {
      return res({ error: 'محاولات كثيرة جداً' }, 429);
    }
    const body = await request.json();
    const email = sanitizeStr(body.email || '', 200).toLowerCase();
    const bruteKey = `login:${clientIP}:${email}`;
    if (isBruteForceLocked(bruteKey)) {
      return res({ error: 'تم تجميد تسجيل الدخول مؤقتاً. حاول بعد 15 دقيقة' }, 429);
    }
    const foundUser = await db.collection('users').findOne({ email, password: hashPw(body.password || '') });
    if (!foundUser) { recordFailedLogin(bruteKey); return res({ error: 'بيانات الدخول غير صحيحة' }, 401); }
    // Only admin can login with email/password
    if (foundUser.role !== 'admin') {
      return res({ error: 'تسجيل الدخول متاح فقط عبر Google' }, 403);
    }
    if (foundUser.banned) return res({ error: 'تم حظر حسابك' }, 403);
    clearBruteForce(bruteKey);
    const token = uuidv4();
    await db.collection('sessions').insertOne({ token, userId: foundUser.id, createdAt: new Date() });
    const { password: _, ...safeUser } = foundUser;
    return res({ user: safeUser, token });
  }

  if (action === 'session' && method === 'GET') {
    const user = await getUser(request, db);
    if (!user) return res({ user: null });
    const { password: _, ...safeUser } = user;
    return res({ user: safeUser });
  }

  if (action === 'logout' && method === 'POST') {
    const auth = request.headers.get('authorization');
    if (auth?.startsWith('Bearer ')) await db.collection('sessions').deleteOne({ token: auth.split(' ')[1] });
    return res({ success: true });
  }

  // Profile update
  if (action === 'profile' && method === 'PUT') {
    const user = await getUser(request, db);
    if (!user) return res({ error: 'غير مصرح' }, 401);
    const body = await request.json();
    const updates = {};
    if (body.name) updates.name = body.name;
    if (body.phone !== undefined) updates.phone = body.phone;
    if (body.countryCode !== undefined) updates.countryCode = body.countryCode;
    if (body.email && body.email !== user.email) {
      const exists = await db.collection('users').findOne({ email: body.email });
      if (exists) return res({ error: 'البريد الإلكتروني مستخدم' }, 400);
      updates.email = body.email;
    }
    await db.collection('users').updateOne({ id: user.id }, { $set: updates });
    const updated = await db.collection('users').findOne({ id: user.id });
    const { password: _, ...safeUser } = updated;
    return res({ user: safeUser });
  }

  // Change password
  if (action === 'change-password' && method === 'POST') {
    const user = await getUser(request, db);
    if (!user) return res({ error: 'غير مصرح' }, 401);
    const body = await request.json();
    if (!body.currentPassword || !body.newPassword) return res({ error: 'جميع الحقول مطلوبة' }, 400);
    if (user.password !== hashPw(body.currentPassword)) return res({ error: 'كلمة المرور الحالية غير صحيحة' }, 400);
    await db.collection('users').updateOne({ id: user.id }, { $set: { password: hashPw(body.newPassword) } });
    return res({ success: true });
  }

  // Forgot password
  if (action === 'forgot-password' && method === 'POST') {
    const body = await request.json();
    const user = await db.collection('users').findOne({ email: body.email });
    if (!user) return res({ success: true }); // Don't reveal if email exists
    const resetToken = uuidv4();
    await db.collection('password_resets').insertOne({
      token: resetToken, userId: user.id, email: user.email,
      expiresAt: new Date(Date.now() + 3600000), createdAt: new Date()
    });
    const baseUrl = process.env.NEXT_PUBLIC_BASE_URL || '';
    const resetUrl = `${baseUrl}?reset=${resetToken}`;
    const settings = await db.collection('settings').findOne({ id: 'main' });
    await sendMail(user.email, 'إعادة تعيين كلمة المرور', resetEmailHtml(resetUrl, settings));
    return res({ success: true });
  }

  // Reset password
  if (action === 'reset-password' && method === 'POST') {
    const body = await request.json();
    const resetDoc = await db.collection('password_resets').findOne({ token: body.token });
    if (!resetDoc || new Date() > new Date(resetDoc.expiresAt)) return res({ error: 'رابط إعادة التعيين غير صالح أو منتهي' }, 400);
    await db.collection('users').updateOne({ id: resetDoc.userId }, { $set: { password: hashPw(body.newPassword) } });
    await db.collection('password_resets').deleteMany({ userId: resetDoc.userId });
    await db.collection('sessions').deleteMany({ userId: resetDoc.userId });
    return res({ success: true });
  }

  return res({ error: 'Not found' }, 404);
}

// ============ CATEGORIES ============
async function handleCategories(path, method, request, db) {
  const user = await getUser(request, db);
  const id = path[0];

  if (method === 'GET' && !id) {
    const cats = await db.collection('categories').find({ active: true }).sort({ order: 1 }).toArray();
    for (const cat of cats) cat.productCount = await db.collection('products').countDocuments({ categoryId: cat.id, active: true });
    return res(cats);
  }
  if (method === 'GET' && id === 'all') {
    const cats = await db.collection('categories').find({}).sort({ order: 1 }).toArray();
    for (const cat of cats) cat.productCount = await db.collection('products').countDocuments({ categoryId: cat.id });
    return res(cats);
  }
  if (method === 'POST') {
    if (!user || user.role !== 'admin') return res({ error: 'غير مصرح' }, 403);
    const body = await request.json();
    const cat = { id: uuidv4(), name: body.name, image: body.image || '', order: body.order || 0, active: body.active !== false, createdAt: new Date() };
    await db.collection('categories').insertOne(cat);
    return res(cat, 201);
  }
  if (method === 'PUT' && id) {
    if (!user || user.role !== 'admin') return res({ error: 'غير مصرح' }, 403);
    const body = await request.json();
    const updates = {};
    ['name', 'image', 'order', 'active'].forEach(f => { if (body[f] !== undefined) updates[f] = body[f]; });
    await db.collection('categories').updateOne({ id }, { $set: updates });
    return res(await db.collection('categories').findOne({ id }));
  }
  if (method === 'DELETE' && id) {
    if (!user || user.role !== 'admin') return res({ error: 'غير مصرح' }, 403);
    await db.collection('categories').deleteOne({ id });
    return res({ success: true });
  }
  return res({ error: 'Not found' }, 404);
}

// ============ PRODUCTS ============
async function handleProducts(path, method, request, db) {
  const user = await getUser(request, db);
  const id = path[0];

  if (method === 'GET' && !id) {
    const url = new URL(request.url);
    const filter = {};
    if (!url.searchParams.get('all')) filter.active = true;
    if (url.searchParams.get('categoryId')) filter.categoryId = url.searchParams.get('categoryId');
    if (url.searchParams.get('featured') === 'true') filter.featured = true;
    if (url.searchParams.get('search')) filter.name = { $regex: url.searchParams.get('search'), $options: 'i' };

    const products = await db.collection('products').find(filter).sort({ createdAt: -1 }).toArray();
    const codeCounts = await db.collection('codes').aggregate([{ $match: { status: 'available' } }, { $group: { _id: '$productId', count: { $sum: 1 } } }]).toArray();
    const countMap = {}; codeCounts.forEach(c => { countMap[c._id] = c.count; });
    const reviewStats = await db.collection('reviews').aggregate([{ $match: { approved: true } }, { $group: { _id: '$productId', avg: { $avg: '$rating' }, count: { $sum: 1 } } }]).toArray();
    const reviewMap = {}; reviewStats.forEach(r => { reviewMap[r._id] = { avgRating: Math.round(r.avg * 10) / 10, reviewCount: r.count }; });
    products.forEach(p => { p.stock = countMap[p.id] || 0; p.avgRating = reviewMap[p.id]?.avgRating || 0; p.reviewCount = reviewMap[p.id]?.reviewCount || 0; });
    return res(products);
  }

  if (method === 'GET' && id) {
    const product = await db.collection('products').findOne({ id });
    if (!product) return res({ error: 'المنتج غير موجود' }, 404);
    product.stock = await db.collection('codes').countDocuments({ productId: id, status: 'available' });
    product.reviews = await db.collection('reviews').find({ productId: id, approved: true }).sort({ createdAt: -1 }).toArray();
    const stats = await db.collection('reviews').aggregate([{ $match: { productId: id, approved: true } }, { $group: { _id: null, avg: { $avg: '$rating' }, count: { $sum: 1 } } }]).toArray();
    product.avgRating = stats[0]?.avg ? Math.round(stats[0].avg * 10) / 10 : 0;
    product.reviewCount = stats[0]?.count || 0;
    if (product.categoryId) { const cat = await db.collection('categories').findOne({ id: product.categoryId }); product.categoryName = cat?.name || ''; }
    return res(product);
  }

  if (method === 'POST') {
    if (!user || user.role !== 'admin') return res({ error: 'غير مصرح' }, 403);
    const body = await request.json();
    const product = {
      id: uuidv4(), name: body.name, description: body.description || '',
      price: parseFloat(body.price) || 0, originalPrice: parseFloat(body.originalPrice) || 0,
      discount: parseFloat(body.discount) || 0, categoryId: body.categoryId || '',
      image: body.image || '', active: body.active !== false, featured: body.featured || false, createdAt: new Date()
    };
    await db.collection('products').insertOne(product);
    return res(product, 201);
  }

  if (method === 'PUT' && id) {
    if (!user || user.role !== 'admin') return res({ error: 'غير مصرح' }, 403);
    const body = await request.json();
    const updates = {};
    ['name', 'description', 'price', 'originalPrice', 'discount', 'categoryId', 'image', 'active', 'featured'].forEach(f => { if (body[f] !== undefined) updates[f] = body[f]; });
    ['price', 'originalPrice', 'discount'].forEach(f => { if (updates[f] !== undefined) updates[f] = parseFloat(updates[f]); });
    await db.collection('products').updateOne({ id }, { $set: updates });
    return res(await db.collection('products').findOne({ id }));
  }

  if (method === 'DELETE' && id) {
    if (!user || user.role !== 'admin') return res({ error: 'غير مصرح' }, 403);
    await db.collection('products').deleteOne({ id });
    await db.collection('codes').deleteMany({ productId: id });
    return res({ success: true });
  }
  return res({ error: 'Not found' }, 404);
}

// ============ CODES ============
async function handleCodes(path, method, request, db) {
  const user = await getUser(request, db);
  if (!user || user.role !== 'admin') return res({ error: 'غير مصرح' }, 403);
  const id = path[0];

  if (method === 'GET') {
    const url = new URL(request.url);
    const productId = url.searchParams.get('productId');
    if (!productId) return res({ error: 'productId مطلوب' }, 400);
    return res(await db.collection('codes').find({ productId }).sort({ createdAt: -1 }).toArray());
  }
  if (method === 'POST') {
    const body = await request.json();
    if (!body.productId || !body.codes?.length) return res({ error: 'بيانات غير صحيحة' }, 400);
    const docs = body.codes.filter(c => c.trim()).map(code => ({
      id: uuidv4(), productId: body.productId, code: code.trim(), status: 'available', orderId: null, createdAt: new Date()
    }));
    if (docs.length > 0) await db.collection('codes').insertMany(docs);
    return res({ added: docs.length }, 201);
  }
  if (method === 'DELETE' && id) {
    await db.collection('codes').deleteOne({ id });
    return res({ success: true });
  }
  return res({ error: 'Not found' }, 404);
}

// ============ ORDERS ============
async function handleOrders(path, method, request, db) {
  const user = await getUser(request, db);
  const id = path[0];

  if (method === 'GET' && !id) {
    if (!user) return res({ error: 'غير مصرح' }, 401);
    // Admin sees all orders; buyers only see paid/completed orders (NOT pending_payment)
    const filter = user.role === 'admin'
      ? {}
      : { userId: user.id, status: { $in: ['completed', 'delivered', 'pending_delivery'] } };
    return res(await db.collection('orders').find(filter).sort({ createdAt: -1 }).toArray());
  }
  if (method === 'GET' && id) {
    if (!user) return res({ error: 'غير مصرح' }, 401);
    const order = await db.collection('orders').findOne({ id });
    if (!order) return res({ error: 'الطلب غير موجود' }, 404);
    if (user.role !== 'admin' && order.userId !== user.id) return res({ error: 'غير مصرح' }, 403);
    // Buyers can't see pending_payment orders (they don't know about them)
    if (user.role !== 'admin' && order.status === 'pending_payment') return res({ error: 'الطلب غير موجود' }, 404);
    return res(order);
  }

  // POST /api/orders - ONLY for FREE orders (100% discount)
  // Paid orders go through /api/paypal/init-payment → /api/paypal/capture-order
  if (method === 'POST') {
    if (!user) return res({ error: 'يجب تسجيل الدخول أولاً' }, 401);
    const clientIP = getClientIP(request);
    if (!rateLimit(clientIP, 'create-order', 10, 60000)) {
      return res({ error: 'طلبات كثيرة جداً، يرجى الانتظار' }, 429);
    }
    const body = await request.json();
    if (!body.items?.length) return res({ error: 'السلة فارغة' }, 400);

    // Validate and calculate cart from DB (never trust client prices)
    const orderId = uuidv4();
    let subtotal = 0;
    const orderItems = [];

    for (const item of body.items) {
      const productId = sanitizeStr(item.productId, 100);
      const product = await db.collection('products').findOne({ id: productId, active: true });
      if (!product) continue;
      const price = product.discount > 0 ? Math.round(product.price * (1 - product.discount / 100) * 100) / 100 : product.price;
      const qty = Math.min(Math.max(parseInt(item.quantity) || 1, 1), 50);
      orderItems.push({ productId: product.id, productName: product.name, productImage: product.image, price, quantity: qty, deliveredCodes: [], pendingCount: qty });
      subtotal += price * qty;
    }

    if (orderItems.length === 0) return res({ error: 'لا توجد منتجات صالحة' }, 400);

    // Validate discount code
    let discountAmount = 0, appliedDiscount = null;
    if (body.discountCode) {
      const discCode = sanitizeStr(body.discountCode, 100);
      const disc = await db.collection('discount_codes').findOne({ code: discCode, active: true });
      if (disc && (!disc.maxUses || disc.currentUses < disc.maxUses)) {
        const notExpired = !disc.expiresAt || new Date(disc.expiresAt) > new Date();
        if (notExpired && subtotal >= (disc.minOrder || 0)) {
          discountAmount = disc.type === 'percentage' ? subtotal * (disc.value / 100) : Math.min(disc.value, subtotal);
          discountAmount = Math.round(discountAmount * 100) / 100;
          appliedDiscount = disc.code;
        }
      }
    }

    const total = Math.round((subtotal - discountAmount) * 100) / 100;

    // SECURITY: This endpoint ONLY handles free orders
    if (total > 0.01) {
      return res({ error: 'الطلبات المدفوعة تتم عبر PayPal فقط' }, 400);
    }

    // Free order: create immediately, deliver codes, increment discount usage
    if (appliedDiscount) {
      await db.collection('discount_codes').updateOne({ code: appliedDiscount }, { $inc: { currentUses: 1 } });
    }

    // Deliver codes for free order
    let hasPending = false;
    for (const item of orderItems) {
      const deliveredCodes = [];
      for (let i = 0; i < item.quantity; i++) {
        const codeDoc = await db.collection('codes').findOneAndUpdate(
          { productId: item.productId, status: 'available' },
          { $set: { status: 'sold', orderId, soldAt: new Date() } },
          { returnDocument: 'after' }
        );
        if (codeDoc) deliveredCodes.push(codeDoc.code);
      }
      item.deliveredCodes = deliveredCodes;
      item.pendingCount = item.quantity - deliveredCodes.length;
      if (item.pendingCount > 0) hasPending = true;
    }

    const finalStatus = hasPending ? 'pending_delivery' : 'completed';
    const order = {
      id: orderId, userId: user.id, userEmail: user.email, userName: user.name,
      buyerName: sanitizeStr(body.buyerName || user.name || '', 100),
      phone: body.whatsAppNumber || '', whatsAppNumber: body.whatsAppNumber || '',
      countryCode: sanitizeStr(body.countryCode || '', 10),
      items: orderItems, subtotal, discountCode: appliedDiscount, discountAmount,
      total: 0, status: finalStatus, paymentMethod: 'free',
      createdAt: new Date()
    };
    await db.collection('orders').insertOne(order);
    console.log(`[Free Order] OrderID: ${orderId.slice(0,8)}, Status: ${finalStatus}`);

    // Send notifications
    try {
      const settings = await db.collection('settings').findOne({ id: 'main' });
      await sendMail(user.email, `تأكيد الطلب #${orderId.slice(0, 8)}`, orderEmailHtml(order, settings));
    } catch (e) { console.error('Email error:', e.message); }
    try { await sendDiscordNotification(order); } catch (e) {}

    return res(order, 201);
  }

  if (method === 'PUT' && id) {
    const body = await request.json();
    
    // Allow users to update their own free orders, admins can update any
    const order = await db.collection('orders').findOne({ id });
    if (!order) return res({ error: 'الطلب غير موجود' }, 404);
    
    const isOwner = user && user.id === order.userId;
    const isAdmin = user && user.role === 'admin';
    
    if (!isOwner && !isAdmin) return res({ error: 'غير مصرح' }, 403);
    
    if (body.action === 'deliver') {
      if (!isAdmin) return res({ error: 'غير مصرح' }, 403);
      const itemIdx = body.itemIndex;
      const newCodes = body.codes || [];
      if (itemIdx !== undefined && order.items[itemIdx]) {
        order.items[itemIdx].deliveredCodes.push(...newCodes);
        order.items[itemIdx].pendingCount = Math.max(0, order.items[itemIdx].pendingCount - newCodes.length);
      }
      const allDelivered = order.items.every(i => i.pendingCount === 0);
      const status = allDelivered ? 'delivered' : 'pending_delivery';
      await db.collection('orders').updateOne({ id }, { $set: { items: order.items, status } });

      // Send delivery email
      if (allDelivered) {
        const settings = await db.collection('settings').findOne({ id: 'main' });
        const updatedOrder = await db.collection('orders').findOne({ id });
        await sendMail(order.userEmail, `تم تسليم طلبك #${id.slice(0, 8)}`, orderEmailHtml(updatedOrder, settings));
      }
      return res({ ...order, status });
    }
    
    // Update status (allow for free orders by owner, or admin for any)
    if (body.status) {
      await db.collection('orders').updateOne({ id }, { $set: { status: body.status, updatedAt: new Date() } });
    }
    return res(await db.collection('orders').findOne({ id }));
  }
  return res({ error: 'Not found' }, 404);
}

// ============ REVIEWS (with approval) ============
async function handleReviews(path, method, request, db) {
  const user = await getUser(request, db);
  const id = path[0];

  if (method === 'GET') {
    const url = new URL(request.url);
    const productId = url.searchParams.get('productId');
    const userId = url.searchParams.get('userId');
    const orderId = url.searchParams.get('orderId');
    const all = url.searchParams.get('all');
    const approved = url.searchParams.get('approved');

    if (all === 'true' && user?.role === 'admin') {
      return res(await db.collection('reviews').find({}).sort({ createdAt: -1 }).toArray());
    }
    const filter = {};
    if (productId) filter.productId = productId;
    if (userId) filter.userId = userId;
    if (orderId) filter.orderId = orderId;
    if (approved !== 'false') filter.approved = true;
    return res(await db.collection('reviews').find(filter).sort({ createdAt: -1 }).toArray());
  }

  if (method === 'POST') {
    if (!user) return res({ error: 'يجب تسجيل الدخول' }, 401);
    const body = await request.json();
    if (!body.productId || !body.rating) return res({ error: 'بيانات ناقصة' }, 400);
    if (!body.orderId) return res({ error: 'معرف الطلب مطلوب' }, 400);
    
    // Check if user purchased this product in this specific order
    const hasPurchased = await db.collection('orders').findOne({
      id: body.orderId,
      userId: user.id, 
      'items.productId': body.productId,
      status: { $in: ['completed', 'delivered'] }
    });
    if (!hasPurchased) return res({ error: 'يجب شراء المنتج أولاً لتتمكن من التقييم' }, 400);
    
    // Check if user already reviewed this product in THIS order (allow multiple reviews for different orders)
    const existing = await db.collection('reviews').findOne({ 
      productId: body.productId, 
      userId: user.id,
      orderId: body.orderId 
    });
    if (existing) return res({ error: 'لقد قمت بتقييم هذا المنتج في هذا الطلب مسبقاً' }, 400);
    
    const review = {
      id: uuidv4(), 
      productId: body.productId, 
      userId: user.id, 
      userName: user.name,
      orderId: body.orderId,
      rating: Math.min(5, Math.max(1, parseInt(body.rating))),
      comment: sanitizeStr(body.comment || '', 150).slice(0, 150), 
      approved: false, 
      createdAt: new Date()
    };
    await db.collection('reviews').insertOne(review);
    return res(review, 201);
  }

  if (method === 'PUT' && id) {
    if (!user || user.role !== 'admin') return res({ error: 'غير مصرح' }, 403);
    const body = await request.json();
    if (body.approved !== undefined) await db.collection('reviews').updateOne({ id }, { $set: { approved: body.approved } });
    return res(await db.collection('reviews').findOne({ id }));
  }

  if (method === 'DELETE' && id) {
    if (!user || user.role !== 'admin') return res({ error: 'غير مصرح' }, 403);
    await db.collection('reviews').deleteOne({ id });
    return res({ success: true });
  }
  return res({ error: 'Not found' }, 404);
}

// ============ DISCOUNTS ============
async function handleDiscounts(path, method, request, db) {
  const user = await getUser(request, db);
  const id = path[0];

  if (id === 'validate' && method === 'POST') {
    const body = await request.json();
    const disc = await db.collection('discount_codes').findOne({ code: body.code, active: true });
    if (!disc) return res({ error: 'كود الخصم غير صالح' }, 400);
    if (disc.maxUses && disc.currentUses >= disc.maxUses) return res({ error: 'كود الخصم منتهي الاستخدام' }, 400);
    if (disc.expiresAt && new Date(disc.expiresAt) < new Date()) return res({ error: 'كود الخصم منتهي الصلاحية' }, 400);
    return res({ valid: true, type: disc.type, value: disc.value, minOrder: disc.minOrder });
  }

  if (!user || user.role !== 'admin') return res({ error: 'غير مصرح' }, 403);

  if (method === 'GET') return res(await db.collection('discount_codes').find({}).sort({ createdAt: -1 }).toArray());

  if (method === 'POST') {
    const body = await request.json();
    const disc = {
      id: uuidv4(), code: body.code, type: body.type || 'percentage',
      value: parseFloat(body.value) || 0, minOrder: parseFloat(body.minOrder) || 0,
      maxUses: parseInt(body.maxUses) || 0, currentUses: 0,
      active: body.active !== false, expiresAt: body.expiresAt || null, createdAt: new Date()
    };
    await db.collection('discount_codes').insertOne(disc);
    return res(disc, 201);
  }

  if (method === 'PUT' && id) {
    const body = await request.json();
    const updates = {};
    ['code', 'type', 'value', 'minOrder', 'maxUses', 'active', 'expiresAt'].forEach(f => { if (body[f] !== undefined) updates[f] = body[f]; });
    if (updates.value !== undefined) updates.value = parseFloat(updates.value);
    if (updates.minOrder !== undefined) updates.minOrder = parseFloat(updates.minOrder);
    if (updates.maxUses !== undefined) updates.maxUses = parseInt(updates.maxUses);
    await db.collection('discount_codes').updateOne({ id }, { $set: updates });
    return res(await db.collection('discount_codes').findOne({ id }));
  }

  if (method === 'DELETE' && id) {
    await db.collection('discount_codes').deleteOne({ id });
    return res({ success: true });
  }
  return res({ error: 'Not found' }, 404);
}

// ============ SETTINGS ============
async function handleSettings(path, method, request, db) {
  if (method === 'GET') {
    let settings = await db.collection('settings').findOne({ id: 'main' });
    if (!settings) {
      settings = {
        id: 'main', siteName: 'FAST STORE', logo: '', favicon: '', ogImage: '',
        primaryColor: '#8b5cf6', secondaryColor: '#22d3ee',
        bgColor: '#09090b', bgCardColor: '#12121f', bgInputColor: '#0a0a15', bgHoverColor: '#1a1a2e',
        contactEmail: '', contactPhone: '', whatsapp: '', discord: '', telegram: '',
        heroTitle: '', heroSubtitle: '', footerText: 'جميع الحقوق محفوظة',
        currencies: ['USD', 'SAR', 'KWD', 'AED', 'BHD', 'QAR', 'OMR'], defaultCurrency: 'USD'
      };
      await db.collection('settings').insertOne(settings);
    }
    return res(settings);
  }
  if (method === 'PUT') {
    const user = await getUser(request, db);
    if (!user || user.role !== 'admin') return res({ error: 'غير مصرح' }, 403);
    const body = await request.json();
    const updates = {};
    ['siteName', 'logo', 'favicon', 'ogImage', 'primaryColor', 'secondaryColor', 'bgColor', 'bgCardColor', 'bgInputColor', 'bgHoverColor', 'contactEmail', 'contactPhone', 'whatsapp', 'discord', 'telegram', 'heroTitle', 'heroSubtitle', 'footerText', 'currencies', 'defaultCurrency'].forEach(f => {
      if (body[f] !== undefined) updates[f] = body[f];
    });
    await db.collection('settings').updateOne({ id: 'main' }, { $set: updates }, { upsert: true });
    return res(await db.collection('settings').findOne({ id: 'main' }));
  }
  return res({ error: 'Not found' }, 404);
}

// ============ USERS ============
async function handleUsers(path, method, request, db) {
  const user = await getUser(request, db);
  if (!user || user.role !== 'admin') return res({ error: 'غير مصرح' }, 403);
  const id = path[0];
  if (method === 'GET') return res(await db.collection('users').find({}).project({ password: 0 }).sort({ createdAt: -1 }).toArray());
  if (method === 'PUT' && id) {
    const body = await request.json();
    const updates = {};
    // SECURITY: Prevent admin from demoting themselves or modifying protected admin
    const targetUser = await db.collection('users').findOne({ id });
    if (!targetUser) return res({ error: 'المستخدم غير موجود' }, 404);
    if (targetUser.isProtectedAdmin && body.role === 'user') return res({ error: 'لا يمكن إزالة صلاحيات المدير الأساسي' }, 403);
    if (id === user.id && body.role === 'user') return res({ error: 'لا يمكنك إزالة صلاحياتك' }, 403);
    if (body.role !== undefined) updates.role = body.role;
    if (body.banned !== undefined) updates.banned = body.banned;
    await db.collection('users').updateOne({ id }, { $set: updates });
    if (body.banned) await db.collection('sessions').deleteMany({ userId: id });
    return res(await db.collection('users').findOne({ id }, { projection: { password: 0 } }));
  }
  return res({ error: 'Not found' }, 404);
}

// ============ SLIDERS ============
async function handleSliders(path, method, request, db) {
  const id = path[0];
  if (method === 'GET') {
    const url = new URL(request.url);
    const all = url.searchParams.get('all');
    if (all === 'true') return res(await db.collection('sliders').find({}).sort({ order: 1 }).toArray());
    return res(await db.collection('sliders').find({ active: true }).sort({ order: 1 }).toArray());
  }
  const user = await getUser(request, db);
  if (!user || user.role !== 'admin') return res({ error: 'غير مصرح' }, 403);
  if (method === 'POST') {
    const body = await request.json();
    const slider = { id: uuidv4(), image: body.image || '', title: body.title || '', link: body.link || '', order: body.order || 0, active: body.active !== false, createdAt: new Date() };
    await db.collection('sliders').insertOne(slider);
    return res(slider, 201);
  }
  if (method === 'PUT' && id) {
    const body = await request.json();
    const updates = {};
    ['image', 'title', 'link', 'order', 'active'].forEach(f => { if (body[f] !== undefined) updates[f] = body[f]; });
    await db.collection('sliders').updateOne({ id }, { $set: updates });
    return res(await db.collection('sliders').findOne({ id }));
  }
  if (method === 'DELETE' && id) { await db.collection('sliders').deleteOne({ id }); return res({ success: true }); }
  return res({ error: 'Not found' }, 404);
}

// ============ FAQS ============
async function handleFaqs(path, method, request, db) {
  const id = path[0];
  if (method === 'GET') return res(await db.collection('faqs').find({ active: true }).sort({ order: 1 }).toArray());
  const user = await getUser(request, db);
  if (!user || user.role !== 'admin') return res({ error: 'غير مصرح' }, 403);
  if (method === 'POST') {
    const body = await request.json();
    const faq = { id: uuidv4(), question: body.question || '', answer: body.answer || '', order: body.order || 0, active: body.active !== false, createdAt: new Date() };
    await db.collection('faqs').insertOne(faq);
    return res(faq, 201);
  }
  if (method === 'PUT' && id) {
    const body = await request.json();
    const updates = {};
    ['question', 'answer', 'order', 'active'].forEach(f => { if (body[f] !== undefined) updates[f] = body[f]; });
    await db.collection('faqs').updateOne({ id }, { $set: updates });
    return res(await db.collection('faqs').findOne({ id }));
  }
  if (method === 'DELETE' && id) { await db.collection('faqs').deleteOne({ id }); return res({ success: true }); }
  return res({ error: 'Not found' }, 404);
}

// ============ STATS ============
async function handleStats(path, method, request, db) {
  const user = await getUser(request, db);
  if (!user || user.role !== 'admin') return res({ error: 'غير مصرح' }, 403);

  // Paid orders filter: only completed/delivered, non-free
  const paidFilter = { status: { $in: ['completed', 'delivered'] }, total: { $gt: 0 } };

  const [totalProducts, totalOrders, totalUsers, pendingOrders, totalCodes, availableCodes, soldCodes] = await Promise.all([
    db.collection('products').countDocuments(),
    db.collection('orders').countDocuments(paidFilter), // Only PAID orders count
    db.collection('users').countDocuments(),
    db.collection('orders').countDocuments({ status: 'pending_delivery' }),
    db.collection('codes').countDocuments(),
    db.collection('codes').countDocuments({ status: 'available' }),
    db.collection('codes').countDocuments({ status: 'sold' }),
  ]);

  // Revenue: only completed/delivered orders, exclude free (total=0)
  const revenueAgg = await db.collection('orders').aggregate([
    { $match: paidFilter },
    { $group: { _id: null, total: { $sum: '$total' } } }
  ]).toArray();

  const pendingReviews = await db.collection('reviews').countDocuments({ approved: false });
  // Recent orders for admin: show all except abandoned pending_payment older than 2h
  const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
  const recentOrders = await db.collection('orders').find({
    $or: [
      { status: { $ne: 'pending_payment' } },
      { status: 'pending_payment', createdAt: { $gte: twoHoursAgo } }
    ]
  }).sort({ createdAt: -1 }).limit(10).toArray();

  return res({ totalProducts, totalOrders, totalUsers, pendingOrders, totalCodes, availableCodes, soldCodes, totalRevenue: revenueAgg[0]?.total || 0, pendingReviews, recentOrders });
}

// ============ PAYPAL INTEGRATION ============
function getPayPalApiBase() {
  const mode = process.env.PAYPAL_MODE || 'sandbox';
  return mode === 'live' ? 'https://api-m.paypal.com' : 'https://api-m.sandbox.paypal.com';
}

async function getPayPalAccessToken() {
  const paypalBase = getPayPalApiBase();
  const auth = Buffer.from(`${process.env.PAYPAL_CLIENT_ID}:${process.env.PAYPAL_SECRET}`).toString('base64');
  const tokenResponse = await fetch(`${paypalBase}/v1/oauth2/token`, {
    method: 'POST',
    headers: { 'Authorization': `Basic ${auth}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=client_credentials',
  });
  if (!tokenResponse.ok) throw new Error(`PayPal auth failed: ${tokenResponse.status}`);
  const data = await tokenResponse.json();
  return data.access_token;
}

async function handlePayPal(pathParts, method, request, db) {
  const action = pathParts[0];

  // ============ INIT PAYMENT (Step 1) ============
  // Validates cart, creates PayPal order, stores cart in memory. NO DB save.
  if (action === 'init-payment' && method === 'POST') {
    const user = await getUser(request, db);
    if (!user) return res({ error: 'غير مصرح' }, 401);
    const clientIP = getClientIP(request);
    if (!rateLimit(clientIP, 'init-payment', 15, 60000)) {
      return res({ error: 'طلبات كثيرة جداً' }, 429);
    }

    const body = await request.json();
    const { items, discountCode, whatsAppNumber, countryCode, buyerName } = body;
    if (!items?.length) return res({ error: 'السلة فارغة' }, 400);
    // Validate phone (max 9 digits) and buyer name
    const cleanPhone = (whatsAppNumber || '').replace(/\D/g, '').slice(0, 9);
    if (!buyerName || sanitizeStr(buyerName, 100).trim().split(' ').length < 2) {
      return res({ error: 'يرجى إدخال الاسم الأول والثاني' }, 400);
    }

    // Validate and calculate cart from DB (never trust client)
    let subtotal = 0;
    const orderItems = [];
    for (const item of items) {
      const productId = sanitizeStr(item.productId, 100);
      const product = await db.collection('products').findOne({ id: productId, active: true });
      if (!product) continue;
      const price = product.discount > 0 ? Math.round(product.price * (1 - product.discount / 100) * 100) / 100 : product.price;
      const qty = Math.min(Math.max(parseInt(item.quantity) || 1, 1), 50);
      orderItems.push({ productId: product.id, productName: product.name, productImage: product.image, price, quantity: qty });
      subtotal += price * qty;
    }
    if (orderItems.length === 0) return res({ error: 'لا توجد منتجات صالحة' }, 400);

    // Validate discount (but do NOT increment usage yet)
    let discountAmount = 0, appliedDiscount = null, discountInfo = null;
    if (discountCode) {
      const discCodeClean = sanitizeStr(discountCode, 100);
      const disc = await db.collection('discount_codes').findOne({ code: discCodeClean, active: true });
      if (disc && (!disc.maxUses || disc.currentUses < disc.maxUses)) {
        const notExpired = !disc.expiresAt || new Date(disc.expiresAt) > new Date();
        if (notExpired && subtotal >= (disc.minOrder || 0)) {
          discountAmount = disc.type === 'percentage' ? subtotal * (disc.value / 100) : Math.min(disc.value, subtotal);
          discountAmount = Math.round(discountAmount * 100) / 100;
          appliedDiscount = disc.code;
          discountInfo = { id: disc.id, code: disc.code, type: disc.type, value: disc.value };
        }
      }
    }

    const total = Math.max(0, Math.round((subtotal - discountAmount) * 100) / 100);
    if (total < 0.01) return res({ error: 'الطلبات المجانية لا تحتاج PayPal' }, 400);

    // Create PayPal order
    const paypalClientId = process.env.PAYPAL_CLIENT_ID;
    if (!paypalClientId || paypalClientId === 'your_paypal_client_id') {
      return res({ error: 'PayPal غير مكون' }, 500);
    }

    try {
      const access_token = await getPayPalAccessToken();
      const paypalBase = getPayPalApiBase();
      const baseUrl = process.env.NEXT_PUBLIC_BASE_URL || '';
      const tempId = uuidv4();

      const createOrderResponse = await fetch(`${paypalBase}/v2/checkout/orders`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${access_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          intent: 'CAPTURE',
          purchase_units: [{
            reference_id: tempId,
            amount: { currency_code: 'USD', value: total.toFixed(2) },
            description: `طلب FAST STORE`,
          }],
          application_context: {
            brand_name: 'FAST STORE', locale: 'ar-SA',
            landing_page: 'NO_PREFERENCE', user_action: 'PAY_NOW', shipping_preference: 'NO_SHIPPING',
            return_url: `${baseUrl}/?payment=success`, cancel_url: `${baseUrl}/?payment=cancelled`,
          },
        }),
      });

      if (!createOrderResponse.ok) {
        const errText = await createOrderResponse.text();
        console.error('[PayPal Init] Failed:', createOrderResponse.status, errText);
        return res({ error: 'فشل إنشاء طلب الدفع' }, 500);
      }

      const paypalOrder = await createOrderResponse.json();

      // Store validated cart data in memory (NOT in DB)
      pendingPayments.set(paypalOrder.id, {
        userId: user.id, userEmail: user.email, userName: user.name,
        buyerName: sanitizeStr(buyerName || user.name || '', 100),
        whatsAppNumber: cleanPhone,
        countryCode: sanitizeStr(countryCode || '', 10),
        items: orderItems, subtotal, discountCode: appliedDiscount,
        discountAmount, discountInfo, total,
        createdAt: Date.now()
      });

      console.log(`[PayPal Init] PayPalOrderID: ${paypalOrder.id}, Total: $${total}`);
      return res({ paypalOrderId: paypalOrder.id });

    } catch (e) {
      console.error('[PayPal Init] Error:', e);
      return res({ error: 'خطأ في PayPal' }, 500);
    }
  }

  // ============ CAPTURE PAYMENT (Step 2) ============
  // Captures PayPal payment, THEN creates order in DB, delivers codes
  if (action === 'capture-order' && method === 'POST') {
    const user = await getUser(request, db);
    if (!user) return res({ error: 'غير مصرح' }, 401);

    const body = await request.json();
    const { paypalOrderId } = body;
    if (!paypalOrderId) return res({ error: 'معرف PayPal مطلوب' }, 400);

    // Check if this PayPal order was already processed (idempotency)
    const existingOrder = await db.collection('orders').findOne({ paypalOrderId, userId: user.id });
    if (existingOrder) {
      console.log(`[PayPal Capture] Already processed: ${paypalOrderId}`);
      return res({ success: true, status: existingOrder.status, orderId: existingOrder.id, alreadyProcessed: true });
    }

    // Retrieve pending payment data from memory
    const pendingData = pendingPayments.get(paypalOrderId);
    if (!pendingData) {
      console.error(`[PayPal Capture] No pending data for: ${paypalOrderId}`);
      return res({ error: 'بيانات الطلب غير موجودة أو انتهت صلاحيتها' }, 400);
    }

    // Security: verify the user matches
    if (pendingData.userId !== user.id) {
      console.warn(`[SECURITY] User mismatch on capture: expected ${pendingData.userId}, got ${user.id}`);
      return res({ error: 'غير مصرح' }, 403);
    }

    try {
      const access_token = await getPayPalAccessToken();
      const paypalBase = getPayPalApiBase();

      // Capture the payment
      console.log(`[PayPal Capture] Capturing: ${paypalOrderId}`);
      const captureResponse = await fetch(`${paypalBase}/v2/checkout/orders/${paypalOrderId}/capture`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${access_token}`, 'Content-Type': 'application/json' },
      });

      const captureData = await captureResponse.json();

      // Handle "already captured" (422)
      if (!captureResponse.ok) {
        const errorIssue = captureData?.details?.[0]?.issue || '';
        if (captureResponse.status === 422 && (errorIssue.includes('ALREADY') || errorIssue.includes('COMPLETED'))) {
          console.log(`[PayPal Capture] PayPal says already captured`);
          // Fall through to create order
        } else {
          console.error('[PayPal Capture] Error:', captureData);
          return res({ error: 'فشل تأكيد الدفع', details: captureData?.details?.[0]?.description }, 500);
        }
      } else if (captureData.status !== 'COMPLETED') {
        return res({ error: 'الدفع غير مكتمل', status: captureData.status }, 400);
      }

      // Payment confirmed! Now create the order in DB
      const orderId = uuidv4();
      const orderItems = [...pendingData.items];
      let hasPending = false;

      // Deliver codes
      for (const item of orderItems) {
        const deliveredCodes = [];
        for (let i = 0; i < item.quantity; i++) {
          const codeDoc = await db.collection('codes').findOneAndUpdate(
            { productId: item.productId, status: 'available' },
            { $set: { status: 'sold', orderId, soldAt: new Date() } },
            { returnDocument: 'after' }
          );
          if (codeDoc) deliveredCodes.push(codeDoc.code);
        }
        item.deliveredCodes = deliveredCodes;
        item.pendingCount = item.quantity - deliveredCodes.length;
        if (item.pendingCount > 0) hasPending = true;
      }

      const finalStatus = hasPending ? 'pending_delivery' : 'completed';

      // Increment discount code usage NOW (payment confirmed)
      if (pendingData.discountInfo) {
        await db.collection('discount_codes').updateOne(
          { id: pendingData.discountInfo.id },
          { $inc: { currentUses: 1 } }
        );
      }

      // Create order in DB (ONLY after successful payment)
      const order = {
        id: orderId, userId: user.id, userEmail: user.email, userName: user.name,
        buyerName: pendingData.buyerName || user.name,
        phone: pendingData.whatsAppNumber, whatsAppNumber: pendingData.whatsAppNumber,
        countryCode: pendingData.countryCode,
        items: orderItems, subtotal: pendingData.subtotal,
        discountCode: pendingData.discountCode, discountAmount: pendingData.discountAmount,
        total: pendingData.total, status: finalStatus,
        paymentMethod: 'paypal', paypalOrderId,
        paymentId: paypalOrderId, paymentCompletedAt: new Date(),
        createdAt: new Date()
      };
      await db.collection('orders').insertOne(order);

      // Remove from pending
      pendingPayments.delete(paypalOrderId);
      console.log(`[PayPal Capture] Order created: ${orderId.slice(0,8)}, Status: ${finalStatus}`);

      // Send notifications
      try {
        const settings = await db.collection('settings').findOne({ id: 'main' });
        await sendMail(user.email, `تأكيد الطلب #${orderId.slice(0, 8)} - FAST STORE`, orderEmailHtml(order, settings));
      } catch (e) { console.error('Email error:', e.message); }
      try { await sendDiscordNotification(order); } catch (e) {}

      return res({ success: true, status: finalStatus, orderId });

    } catch (e) {
      console.error('[PayPal Capture] Exception:', e);
      return res({ error: 'خطأ في تأكيد الدفع' }, 500);
    }
  }

  // Legacy create-order redirect (for backward compatibility)
  if (action === 'create-order' && method === 'POST') {
    return res({ error: 'يرجى استخدام init-payment بدلاً من create-order' }, 400);
  }

  return res({ error: 'Not found' }, 404);
}

// ============ GOOGLE OAUTH (EMERGENT AUTH) ============
async function handleGoogleAuth(pathParts, method, request, db) {
  const action = pathParts[0];

  // Exchange session_id for user data from Emergent Auth
  if (action === 'google-session' && method === 'POST') {
    const body = await request.json();
    const { session_id } = body;
    
    if (!session_id) return res({ error: 'session_id مطلوب' }, 400);
    
    try {
      // Call Emergent Auth to get user data
      const response = await fetch('https://demobackend.emergentagent.com/auth/v1/env/oauth/session-data', {
        headers: {
          'X-Session-ID': session_id,
        },
      });
      
      if (!response.ok) {
        console.error('Emergent Auth error:', await response.text());
        return res({ error: 'فشل التحقق من Google' }, 401);
      }
      
      const userData = await response.json();
      const { id: googleId, email, name, picture, session_token } = userData;
      
      // Check if user exists by email
      let user = await db.collection('users').findOne({ email });
      
      if (user) {
        // SECURITY: Block OAuth login for protected admin accounts
        if (user.role === 'admin' && !user.googleId) {
          console.warn(`[SECURITY] OAuth attempt on admin account: ${email}`);
          return res({ error: 'هذا الحساب محمي. استخدم طريقة الدخول المخصصة' }, 403);
        }
        if (user.banned) return res({ error: 'تم حظر حسابك' }, 403);
        // Update existing user with Google data if needed
        if (!user.googleId) {
          await db.collection('users').updateOne(
            { id: user.id },
            { $set: { googleId, picture, name: name || user.name, updatedAt: new Date() } }
          );
        }
      } else {
        // Create new user
        user = {
          id: uuidv4(),
          email,
          name: name || email.split('@')[0],
          googleId,
          picture,
          password: '', // No password for OAuth users
          role: 'user',
          banned: false,
          phone: '',
          countryCode: '',
          createdAt: new Date(),
        };
        await db.collection('users').insertOne(user);
      }
      
      // Create session with Emergent token
      const token = session_token || uuidv4();
      await db.collection('sessions').insertOne({ 
        token, 
        userId: user.id, 
        expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000), // 7 days
        createdAt: new Date() 
      });
      
      const { password: _, ...safeUser } = user;
      return res({ user: safeUser, token, session_token });
      
    } catch (e) {
      console.error('Google OAuth error:', e);
      return res({ error: 'خطأ في تسجيل الدخول عبر Google' }, 500);
    }
  }

  return res({ error: 'Not found' }, 404);
}

// ============ UPLOAD ============
async function handleUpload(pathParts, method, request, db) {
  if (method !== 'POST') return res({ error: 'Method not allowed' }, 405);
  const user = await getUser(request, db);
  if (!user || user.role !== 'admin') return res({ error: 'غير مصرح' }, 403);
  try {
    const formData = await request.formData();
    const file = formData.get('file');
    if (!file) return res({ error: 'لم يتم تحديد ملف' }, 400);
    const allowedTypes = ['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/svg+xml', 'image/x-icon', 'image/vnd.microsoft.icon'];
    if (!allowedTypes.includes(file.type)) return res({ error: 'نوع الملف غير مسموح' }, 400);
    const bytes = await file.arrayBuffer();
    if (bytes.byteLength > 5 * 1024 * 1024) return res({ error: 'حجم الملف كبير (الحد 5MB)' }, 400);
    const buffer = Buffer.from(bytes);
    const ext = file.name.split('.').pop().toLowerCase();
    const safeName = `${uuidv4()}.${ext}`;
    const uploadDir = path.join(process.cwd(), 'public', 'uploads');
    await fs.mkdir(uploadDir, { recursive: true });
    await fs.writeFile(path.join(uploadDir, safeName), buffer);
    return res({ url: `/uploads/${safeName}` }, 201);
  } catch (e) { console.error('Upload error:', e); return res({ error: 'فشل رفع الملف' }, 500); }
}

// ============ EXCHANGE RATES ============
async function handleExchangeRates(pathParts, method, request, db) {
  const rates = await getExchangeRates();
  return res({ rates: { USD: 1, SAR: rates?.SAR || 3.75, KWD: rates?.KWD || 0.31, AED: rates?.AED || 3.67, BHD: rates?.BHD || 0.376, QAR: rates?.QAR || 3.64, OMR: rates?.OMR || 0.385 }, cachedAt: ratesCacheTime });
}

// ============ MAIN ROUTER ============
async function handler(request, context) {
  const secHeaders = {
    'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY',
    'X-XSS-Protection': '1; mode=block', 'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  };

  if (request.method === 'OPTIONS') {
    return new NextResponse(null, { status: 200, headers: { ...secHeaders, 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type, Authorization' } });
  }

  const ip = request.headers.get('x-forwarded-for') || 'unknown';
  if (!rateLimit(ip)) return NextResponse.json({ error: 'تم تجاوز الحد المسموح' }, { status: 429, headers: secHeaders });

  try {
    const params = await context.params;
    const routePath = params?.path || [];
    const resource = routePath[0];
    const db = await getDb();
    let response;
    switch (resource) {
      case 'auth': response = await handleAuth(routePath.slice(1), request.method, request, db); break;
      case 'google-auth': response = await handleGoogleAuth(routePath.slice(1), request.method, request, db); break;
      case 'paypal': response = await handlePayPal(routePath.slice(1), request.method, request, db); break;
      case 'categories': response = await handleCategories(routePath.slice(1), request.method, request, db); break;
      case 'products': response = await handleProducts(routePath.slice(1), request.method, request, db); break;
      case 'codes': response = await handleCodes(routePath.slice(1), request.method, request, db); break;
      case 'orders': response = await handleOrders(routePath.slice(1), request.method, request, db); break;
      case 'reviews': response = await handleReviews(routePath.slice(1), request.method, request, db); break;
      case 'discounts': response = await handleDiscounts(routePath.slice(1), request.method, request, db); break;
      case 'settings': response = await handleSettings(routePath.slice(1), request.method, request, db); break;
      case 'users': response = await handleUsers(routePath.slice(1), request.method, request, db); break;
      case 'sliders': response = await handleSliders(routePath.slice(1), request.method, request, db); break;
      case 'faqs': response = await handleFaqs(routePath.slice(1), request.method, request, db); break;
      case 'stats': response = await handleStats(routePath.slice(1), request.method, request, db); break;
      case 'upload': response = await handleUpload(routePath.slice(1), request.method, request, db); break;
      case 'exchange-rates': response = await handleExchangeRates(routePath.slice(1), request.method, request, db); break;
      default: response = NextResponse.json({ error: 'Not found' }, { status: 404 });
    }
    Object.entries(secHeaders).forEach(([k, v]) => response.headers.set(k, v));
    return response;
  } catch (error) {
    console.error('API Error:', error);
    return NextResponse.json({ error: error.message || 'خطأ في السيرفر' }, { status: 500, headers: secHeaders });
  }
}

export const GET = handler;
export const POST = handler;
export const PUT = handler;
export const DELETE = handler;
export const OPTIONS = handler;
