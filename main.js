// 1. تحميل المكتبات المطلوبة
const { app, BrowserWindow, Notification, ipcMain, Tray, Menu, powerMonitor } = require('electron');
if (!app.isPackaged) require('dotenv').config();
const { autoUpdater } = require('electron-updater');
const path = require('path');
const fs = require('fs');
const ULFA_QUICKCHAT_LIBRARY = require('./ulfa-quickchat-library.js');

// 2. إعدادات التطبيق
app.setAppUserModelId("com.abdu015.thaker");
let win;
let tray = null;
let isQuiting = false;
let notificationsEnabled = true;
let didCheckForUpdates = false;
let hasDownloadedUpdate = false;
const BOT_TOKEN = app.isPackaged ? '' : process.env.DISCORD_BOT_TOKEN;
const startedFromStartup = process.argv.includes('--background-start');
let discordStarted = false;
const APP_ENTRY_URL = require('url').pathToFileURL(path.join(__dirname, 'index.html')).href;

function isTrustedMainRenderer(event) {
    return !!win && !win.isDestroyed() && event?.sender === win.webContents &&
        event.senderFrame?.url === APP_ENTRY_URL;
}

function isTrustedLocalAppWindow(event) {
    if (isTrustedMainRenderer(event)) return true;
    return [taskbarWidget, taskbarDhikrWin].some(window =>
        window && !window.isDestroyed() && event?.sender === window.webContents
    );
}

function requestUpdateCheck() {
    if (!app.isPackaged) return false;
    autoUpdater.checkForUpdatesAndNotify();
    return true;
}

const hasSingleInstanceLock = app.requestSingleInstanceLock();
if (!hasSingleInstanceLock) app.quit();
app.on('second-instance', (_event, commandLine) => {
    if (commandLine.includes('--background-start')) return;
    showMainWindow();
});

const ANNOUNCEMENT_CHANNEL_ID = '1553570598817374208';
const announcementCooldowns = new Map();

function getSchedulerPaths() {
    const base = app.getPath('userData');
    return {
        config: path.join(base, 'prayer-scheduler.json'),
        fired: path.join(base, 'prayer-notification-state.json'),
        ulfa: path.join(base, 'ulfa-profile.json')
    };
}

const PRAYER_KEYS = ['Fajr', 'Dhuhr', 'Asr', 'Maghrib', 'Isha'];
const DEFAULT_IQAMA_OFFSETS = { Fajr: 25, Dhuhr: 20, Asr: 20, Maghrib: 15, Isha: 20 };
let prayerSchedulerConfig = null;
let prayerSchedulerTimer = null;
let prayerSchedulerRefreshAt = 0;
let prayerSchedulerRefreshing = false;
let prayerFiredState = {};

function sanitizeSchedulerConfig(value) {
    if (!value || typeof value !== 'object') return null;
    const latitude = Number(value.latitude), longitude = Number(value.longitude);
    if (!Number.isFinite(latitude) || Math.abs(latitude) > 90 || !Number.isFinite(longitude) || Math.abs(longitude) > 180) return null;
    const timings = {};
    for (const key of PRAYER_KEYS) {
        const match = String(value.timings?.[key] || '').match(/^(\d{1,2}):(\d{2})/);
        if (!match || Number(match[1]) > 23 || Number(match[2]) > 59) return null;
        timings[key] = `${String(Number(match[1])).padStart(2, '0')}:${match[2]}`;
    }
    const sanitizeOffsets = (source, min, max) => Object.fromEntries(
        [...PRAYER_KEYS, 'Friday1'].map(key => {
            const raw = source?.[key];
            if (raw && typeof raw === 'object') {
                const h = Number(raw.h), m = Number(raw.m);
                const total = (Number.isFinite(h) ? h : 0) * 60 + (Number.isFinite(m) ? m : 0);
                return [key, Math.max(min, Math.min(max, total))];
            }
            const number = Number(raw);
            return [key, Number.isFinite(number) ? Math.max(min, Math.min(max, number)) : 0];
        })
    );
    const customAlerts = (Array.isArray(value.customAlerts) ? value.customAlerts : []).slice(0, 100).map((alert, index) => ({
        id: String(alert?.id || index).slice(0, 48),
        prayer: alert?.prayer === 'All' ? 'All' : PRAYER_KEYS.includes(alert?.prayer) ? alert.prayer : '',
        timing: ['before_adhan', 'after_adhan', 'before_iqama', 'before', 'after'].includes(alert?.timing) ? alert.timing : '',
        minutes: Number(alert?.minutes),
        message: String(alert?.message || '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 300),
        active: alert?.active !== false
    })).filter(alert => alert.prayer && alert.timing && Number.isInteger(alert.minutes) && alert.minutes >= 1 && alert.minutes <= 1440 && alert.message);
    return {
        latitude, longitude, timings,
        updatedAt: Number(value.updatedAt) || Date.now(),
        manualOffsets: sanitizeOffsets(value.manualOffsets, -1440, 1440),
        iqamaOffsets: { ...DEFAULT_IQAMA_OFFSETS, ...sanitizeOffsets(value.iqamaOffsets, 0, 180) },
        customAlerts,
        notifyAdhan: value.notifyAdhan !== false,
        notifyIqama: value.notifyIqama !== false
    };
}

function writeJsonAtomically(filePath, value) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const temporaryPath = `${filePath}.tmp`;
    fs.writeFileSync(temporaryPath, JSON.stringify(value), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(temporaryPath, filePath);
}

function savePrayerSchedulerConfig(value) {
    const safeConfig = sanitizeSchedulerConfig(value);
    if (!safeConfig) return false;
    prayerSchedulerConfig = safeConfig;
    try { writeJsonAtomically(getSchedulerPaths().config, safeConfig); }
    catch (error) { console.warn('[تنبيهات الصلاة] تعذر حفظ الإعدادات:', error.message); }
    void refreshPrayerTimingsIfNeeded();
    return true;
}

function loadPrayerSchedulerState() {
    const paths = getSchedulerPaths();
    try { prayerSchedulerConfig = sanitizeSchedulerConfig(JSON.parse(fs.readFileSync(paths.config, 'utf8'))); }
    catch { prayerSchedulerConfig = null; }
    try {
        const value = JSON.parse(fs.readFileSync(paths.fired, 'utf8'));
        prayerFiredState = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
    } catch { prayerFiredState = {}; }
}

function savePrayerFiredState() {
    const now = Date.now();
    prayerFiredState = Object.fromEntries(Object.entries(prayerFiredState)
        .filter(([, timestamp]) => Number(timestamp) > now - 10 * 86400000).slice(-2000));
    try { writeJsonAtomically(getSchedulerPaths().fired, prayerFiredState); }
    catch (error) { console.warn('[تنبيهات الصلاة] تعذر حفظ حالة التنبيهات:', error.message); }
}

function prayerDateFor(now, time, offsetMinutes = 0) {
    const match = String(time || '').match(/^(\d{1,2}):(\d{2})$/);
    if (!match) return null;
    const date = new Date(now);
    date.setHours(Number(match[1]), Number(match[2]), 0, 0);
    date.setMinutes(date.getMinutes() + offsetMinutes);
    return date;
}

function deliverScheduledPrayerNotification(key, dueAt, title, body) {
    const lateBy = Date.now() - dueAt.getTime();
    if (lateBy < 0 || lateBy >= 120000 || prayerFiredState[key]) return;
    prayerFiredState[key] = Date.now();
    savePrayerFiredState();
    if (!Notification.isSupported()) return;
    if (win && !win.isDestroyed() && win.isVisible() && !win.isMinimized() && !win.webContents.isLoading()) {
        win.webContents.send('prayer-scheduled-notification', { key, title, body });
        return;
    }
    const options = { title, body };
    const iconPath = path.join(__dirname, 'icon.png');
    if (fs.existsSync(iconPath)) options.icon = iconPath;
    const notification = new Notification(options);
    notification.on('click', () => showMainWindow());
    notification.show();
}

async function refreshPrayerTimingsIfNeeded(force = false) {
    const config = prayerSchedulerConfig;
    if (!config || prayerSchedulerRefreshing || (!force && Date.now() - prayerSchedulerRefreshAt < 30 * 60000)) return;
    if (!force && Date.now() - config.updatedAt < 6 * 3600000) return;
    prayerSchedulerRefreshing = true;
    prayerSchedulerRefreshAt = Date.now();
    try {
        const url = `https://api.aladhan.com/v1/timings/${Math.floor(Date.now() / 1000)}?latitude=${config.latitude}&longitude=${config.longitude}&method=4`;
        const response = await fetch(url, { signal: AbortSignal.timeout(12000) });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const result = await response.json();
        const updated = sanitizeSchedulerConfig({ ...config, timings: result?.data?.timings, updatedAt: Date.now() });
        if (!updated) throw new Error('بيانات المواقيت غير مكتملة');
        prayerSchedulerConfig = updated;
        writeJsonAtomically(getSchedulerPaths().config, updated);
    } catch (error) {
        console.warn('[تنبيهات الصلاة] سيتم استخدام المواقيت المحفوظة:', error.message);
    } finally { prayerSchedulerRefreshing = false; }
}

function runPrayerScheduler() {
    const config = prayerSchedulerConfig;
    if (!config) return;
    const now = new Date();
    if (Date.now() - config.updatedAt >= 6 * 3600000) void refreshPrayerTimingsIfNeeded();
    const names = { Fajr: 'الفجر', Dhuhr: 'الظهر', Asr: 'العصر', Maghrib: 'المغرب', Isha: 'العشاء' };
    const adjustedTimes = {};
    for (const key of PRAYER_KEYS) {
        const prayerDate = prayerDateFor(now, config.timings[key], config.manualOffsets[key] || 0);
        if (!prayerDate) continue;
            adjustedTimes[key] = prayerDate;
            const stamp = prayerDate.getTime();
            if (config.notifyAdhan) {
                deliverScheduledPrayerNotification(`adhan-${key}-${stamp}`, prayerDate, 'حان وقت الأذان', `حان الآن وقت أذان صلاة ${names[key]}`);
                if (key === 'Dhuhr' && now.getDay() === 5) {
                    const fridayOffset = config.manualOffsets.Friday1 || 0;
                    const baseDhuhr = prayerDateFor(now, config.timings.Dhuhr, 0);
                    const firstAdhan = new Date(baseDhuhr.getTime() - 20 * 60000 + fridayOffset * 60000);
                    deliverScheduledPrayerNotification(`friday1-${firstAdhan.getTime()}`, firstAdhan, 'أذان الجمعة الأول', 'حان الآن وقت أذان الجمعة الأول');
                }
        }
        if (config.notifyIqama) {
            const iqamaDate = new Date(stamp + (config.iqamaOffsets[key] || 0) * 60000);
            deliverScheduledPrayerNotification(`iqama-${key}-${iqamaDate.getTime()}`, iqamaDate, 'حان وقت الإقامة', `حان الآن وقت إقامة صلاة ${names[key]}`);
        }
    }
    for (const alert of config.customAlerts) {
        if (!alert.active) continue;
        const targetKeys = alert.prayer === 'All' ? PRAYER_KEYS : [alert.prayer];
        for (const key of targetKeys) {
            const prayerDate = adjustedTimes[key];
            if (!prayerDate) continue;
            let dueAt;
            if (alert.timing === 'before_adhan' || alert.timing === 'before') dueAt = new Date(prayerDate.getTime() - alert.minutes * 60000);
            else if (alert.timing === 'after_adhan' || alert.timing === 'after') dueAt = new Date(prayerDate.getTime() + alert.minutes * 60000);
            else if (alert.timing === 'before_iqama') dueAt = new Date(prayerDate.getTime() + ((config.iqamaOffsets[key] || 0) - alert.minutes) * 60000);
            if (!dueAt) continue;
            deliverScheduledPrayerNotification(`custom-${alert.id}-${key}-${dueAt.getTime()}`, dueAt, 'تنبيه مخصص', alert.message);
        }
    }
}

function startPrayerScheduler() {
    loadPrayerSchedulerState();
    if (!prayerSchedulerTimer) {
        prayerSchedulerTimer = setInterval(runPrayerScheduler, 15000);
        prayerSchedulerTimer.unref?.();
    }
    runPrayerScheduler();
}

function deliverBroadcastNotification(payload) {
    const emoji = Array.from(String(payload?.emoji || '🔔').replace(/[\u0000-\u001f\u007f]/g, '')).slice(0, 8).join('');
    const message = Array.from(String(payload?.message || '')).slice(0, 500).join('');
    if (!message.trim()) return;
    const safePayload = { emoji, message };
    const sendToApp = () => {
        if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return;
        const send = () => {
            if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return;
            win.webContents.send('broadcast-notification', safePayload);
        };
        if (win.webContents.isLoading()) win.webContents.once('did-finish-load', send);
        else send();
    };

    if (win && win.isVisible() && win.isFocused()) {
        sendToApp();
        return;
    }
    if (!Notification.isSupported()) return;
    const options = {
        title: `${emoji} تنبيه من تطبيق ذَكِّرْ`,
        body: message.replace(/\s+/g, ' ').slice(0, 240)
    };
    const iconPath = path.join(__dirname, 'icon.png');
    if (fs.existsSync(iconPath)) options.icon = iconPath;
    const notification = new Notification(options);
    notification.on('click', () => {
        if (!win || win.isDestroyed()) return;
        if (win.isMinimized()) win.restore();
        win.show();
        win.focus();
        sendToApp();
    });
    notification.show();
}

// إعدادات التحديث التلقائي
autoUpdater.autoDownload = true;
autoUpdater.autoInstallOnAppQuit = false;

// 3. إعداد بوت ديسكورد
const discordEventHandlers = [];
let discordLibrary = null;
let discordInstance = null;
let discordStartTimer = null;
function getDiscordLibrary() {
    if (!discordLibrary) discordLibrary = require('discord.js');
    return discordLibrary;
}
function createDiscordClient() {
    const { Client, GatewayIntentBits } = getDiscordLibrary();
    const instance = new Client({
        intents: [
            GatewayIntentBits.Guilds,
            GatewayIntentBits.GuildMessages,
            GatewayIntentBits.MessageContent,
            GatewayIntentBits.GuildMembers,       // [تواصل v1] لجلب بيانات المطور
            GatewayIntentBits.GuildMessageTyping  // [تواصل v5] typing indicator
        ]
    });
    for (const [eventName, listener] of discordEventHandlers) instance.on(eventName, listener);
    return instance;
}
function getDiscordClient() {
    if (!discordInstance) discordInstance = createDiscordClient();
    return discordInstance;
}
const client = new Proxy(Object.create(null), {
    get(_target, property) {
        const instance = getDiscordClient();
        const value = instance[property];
        return typeof value === 'function' ? value.bind(instance) : value;
    },
    set(_target, property, value) {
        getDiscordClient()[property] = value;
        return true;
    }
});
function onDiscord(eventName, listener) {
    discordEventHandlers.push([eventName, listener]);
    if (discordInstance) discordInstance.on(eventName, listener);
}

function parseNewNoty(content) {
    const body = String(content || '').trim().replace(/^\/newnoty\b\s*/iu, '');
    const match = body.match(/^(?:"([^"\r\n]{1,64})"|'([^'\r\n]{1,64})'|(\S{1,64}))\s+([\s\S]{1,2000})$/u);
    if (!match) return null;
    const emoji = Array.from((match[1] || match[2] || match[3] || '').trim()).slice(0, 8).join('');
    const message = Array.from((match[4] || '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim()).slice(0, 500).join('');
    return emoji && message ? { emoji, message } : null;
}

async function registerNewNotyCommand() {
    try {
        const channel = await client.channels.fetch(ANNOUNCEMENT_CHANNEL_ID);
        if (!channel?.guildId) throw new Error('قناة الإشعارات ليست قناة نصية في سيرفر');
        const guild = await client.guilds.fetch(channel.guildId);
        const commandData = {
            name: 'newnoty',
            description: 'إرسال إشعار مباشر لمستخدمي التطبيق المتصلين',
            options: [
                { type: 3, name: 'emoji', description: 'الإيموجي الظاهر أعلى الإشعار', required: true, max_length: 64 },
                { type: 3, name: 'message', description: 'نص الإشعار', required: true, max_length: 500 }
            ]
        };
        const commands = await guild.commands.fetch();
        const existing = commands.find(command => command.name === 'newnoty');
        if (!existing) await guild.commands.create(commandData);
        console.log('[Discord] أمر /newnoty جاهز.');
    } catch (error) {
        console.warn('[Discord] تعذر تجهيز /newnoty:', error.message);
    }
}

function canSendNewNoty(member) {
    return member?.permissions?.has(getDiscordLibrary().PermissionFlagsBits.ManageMessages) === true;
}

function allowNewNoty(authorId) {
    const lastSentAt = announcementCooldowns.get(authorId) || 0;
    if (Date.now() - lastSentAt < 10000) return false;
    announcementCooldowns.set(authorId, Date.now());
    if (announcementCooldowns.size > 1000) {
        const cutoff = Date.now() - 60000;
        for (const [id, timestamp] of announcementCooldowns) {
            if (timestamp < cutoff) announcementCooldowns.delete(id);
        }
    }
    return true;
}

// Each running app receives announcements directly from Discord; nothing is queued for closed apps.
onDiscord('messageCreate', message => {
    if (message.author.bot || message.channelId !== ANNOUNCEMENT_CHANNEL_ID) return;
    if (!/^\/newnoty(?:\s|$)/iu.test(String(message.content || '').trim())) return;
    if (!canSendNewNoty(message.member)) return;
    if (!allowNewNoty(message.author.id)) return;
    const notification = parseNewNoty(message.content);
    if (notification) deliverBroadcastNotification(notification);
});

onDiscord('interactionCreate', async interaction => {
    if (!interaction.isChatInputCommand() || interaction.commandName !== 'newnoty') return;
    if (interaction.channelId !== ANNOUNCEMENT_CHANNEL_ID) {
        await interaction.reply({ content: 'استخدم الأمر في قناة الإعلانات المخصصة فقط.', ephemeral: true }).catch(() => {});
        return;
    }
    if (!interaction.memberPermissions?.has(getDiscordLibrary().PermissionFlagsBits.ManageMessages)) {
        await interaction.reply({ content: '⛔ هذا الأمر للمشرفين فقط.', ephemeral: true }).catch(() => {});
        return;
    }
    if (!allowNewNoty(interaction.user.id)) {
        await interaction.reply({ content: 'انتظر قليلًا قبل إرسال إشعار آخر.', ephemeral: true }).catch(() => {});
        return;
    }
    const emoji = Array.from(interaction.options.getString('emoji', true).replace(/[\u0000-\u001f\u007f]/g, '').trim()).slice(0, 8).join('');
    const message = Array.from(interaction.options.getString('message', true)
        .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim()).slice(0, 500).join('');
    if (!emoji || !message) {
        await interaction.reply({ content: 'أدخل إيموجي ونصًا صالحين للإشعار.', ephemeral: true }).catch(() => {});
        return;
    }
    deliverBroadcastNotification({ emoji, message });
    await interaction.reply({ content: '✅ تم إرسال الإشعار إلى نسخ التطبيق المتصلة الآن.', ephemeral: true }).catch(() => {});
});

// لا تُضمّن أسرار Discord داخل التطبيق أو ملفات التوزيع. عيّنها في .env محلياً.

// معرف القناة ليس سرًا؛ أبقه نصًا واضحًا، واحفظ التوكن فقط في متغير بيئة خاص.
const CHANNEL_ID = process.env.DISCORD_CHANNEL_ID || '1227138444923845347';

// التحقق من وجود التوكن
let discordStopPromise = Promise.resolve();
let discordGeneration = 0;
function startDiscordClient() {
    if (!BOT_TOKEN || discordStarted || !hasSingleInstanceLock) return;
    discordStarted = true;
    const generation = ++discordGeneration;
    void discordStopPromise.then(() => {
        if (!discordStarted || generation !== discordGeneration || !win || win.isDestroyed()) return;
        // اترك للواجهة فرصة الظهور أولاً، ثم حمّل مكتبة Discord الثقيلة عند الحاجة فقط.
        discordStartTimer = setTimeout(() => {
            discordStartTimer = null;
            if (!discordStarted || generation !== discordGeneration || !win || win.isDestroyed()) return;
            const startingClient = getDiscordClient();
            startingClient.login(BOT_TOKEN).catch(async err => {
                if (generation !== discordGeneration) return;
                discordStarted = false;
                console.error("❌ فشل دخول البوت:", err.message);
                try { await startingClient.destroy(); } catch {}
                if (generation === discordGeneration && discordInstance === startingClient) discordInstance = null;
            });
        }, 1400);
    });
}

function stopDiscordClient() {
    if (!discordStarted) return discordStopPromise;
    discordStarted = false;
    discordGeneration++;
    if (discordStartTimer) { clearTimeout(discordStartTimer); discordStartTimer = null; }
    const stoppingClient = discordInstance;
    if (!stoppingClient) return discordStopPromise;
    discordStopPromise = stoppingClient.destroy().catch(error => {
        console.warn('[Discord] تعذر إيقاف الاتصال:', error.message);
    }).then(() => {
        if (discordInstance === stoppingClient) discordInstance = null;
    });
    return discordStopPromise;
}

onDiscord('ready', () => {
    console.log(`✅ البوت جاهز باسم: ${client.user.tag}`);
    void registerNewNotyCommand();
});

// 4. استقبال الرسائل من ديسكورد وتحويلها لإشعارات
onDiscord('messageCreate', (message) => {
    // ── المنطق الأصلي: إشعارات القناة الرئيسية ──
    if (notificationsEnabled && message.channelId === CHANNEL_ID && !message.author.bot) {
        const displayName = message.member ? message.member.displayName : (message.author.globalName || message.author.username);
        
        const iconPath = path.join(__dirname, 'icon.png');
        const notificationOptions = {
            title: 'تنبيه جديد',
            body: `${displayName}: ${message.content}`
        };
        
        // إضافة الأيقونة فقط إذا كانت موجودة لتجنب الأخطاء
        if (fs.existsSync(iconPath)) {
            notificationOptions.icon = iconPath;
        }

        new Notification(notificationOptions).show();

        if (win) {
            win.webContents.send('discord-notice', { author: displayName, content: message.content });
        }
    }

    // [تواصل v1] Bridge: إذا كانت الرسالة في قناة شات خاصة (مسجلة) وليست من البوت
    if (!message.author.bot && contactChannels.has(message.channelId)) {
        if (message.content.trim() === '/اغلاق') {
            contactArchiveChannel(message.channel);
            return;
        }
        const devName   = message.member ? message.member.displayName : (message.author.globalName || message.author.username);
        const devAvatar = message.author.displayAvatarURL({ size: 64 });

        const sendToRenderer = (payload) => {
            // [v5] نرسل للـ renderer سواء كان التطبيق مفتوحاً (visible) أو مخفياً
            if (win) win.webContents.send('contact-dev-message', payload);
        };

        // [v5] إرسال النص إن وُجد
        if (message.content && message.content.trim()) {
            sendToRenderer({
                name:   devName,
                avatar: devAvatar,
                content: message.content,
                type:   'text',
                ts:     message.createdTimestamp
            });
        }
        // [v5] إرسال كل صورة مرفقة بشكل منفصل
        message.attachments.forEach(att => {
            sendToRenderer({
                name:    devName,
                avatar:  devAvatar,
                content: att.url,
                type:    'image',
                ts:      message.createdTimestamp
            });
        });

        // [v6] إشعار Windows فقط إذا النافذة مخفية أو مب في المقدمة (focused)
        const winNotFocused = !win || !win.isVisible() || !win.isFocused();
        if (winNotFocused) {
            const nIconPath = path.join(__dirname, 'icon.png');
            const nBody = message.content && message.content.trim()
                ? devName + ': ' + message.content
                : devName + ': أرسل صورة 📷';
            const nOpts = { title: '💬 رسالة من فريق الدعم', body: nBody };
            if (fs.existsSync(nIconPath)) nOpts.icon = nIconPath;
            new Notification(nOpts).show();
        }
    }
});

// [تواصل v5] typing indicator — إشعار المستخدم أن المطور يكتب
onDiscord('typingStart', (typing) => {
    if (!contactChannels.has(typing.channel.id)) return;
    if (typing.user.bot) return;
    if (win) win.webContents.send('contact-dev-typing', { name: typing.user.globalName || typing.user.username });
});

// 5. وظائف النافذة والـ Tray
function createWindow(showAfterLoad = true) {
    if (win && !win.isDestroyed()) {
        if (showAfterLoad) { win.show(); win.focus(); }
        return win;
    }
    win = new BrowserWindow({
        icon: path.join(__dirname, 'icon.png'),
        width: 1100,
        height: 800,
        show: false,
        webPreferences: {
            nodeIntegration: false,
            contextIsolation: true,
            sandbox: true,
            preload: path.join(__dirname, 'preload.js'),
            backgroundThrottling: true,
        },
        autoHideMenuBar: true,
        backgroundColor: '#1e293b' // لون خلفية داكن (slate-800 تقريباً) لمنع الشاشة البيضاء
    });

    win.loadFile('index.html');
    win.webContents.setWindowOpenHandler(({ url }) => {
        if (url.startsWith('https://')) require('electron').shell.openExternal(url);
        return { action: 'deny' };
    });
    win.webContents.on('will-navigate', (event, url) => {
        if (url !== APP_ENTRY_URL) event.preventDefault();
    });

    win.once('ready-to-show', () => {
        if (showAfterLoad && win && !win.isDestroyed()) {
            win.show();
            win.focus();
        }
    });

    win.on('close', (event) => {
        if (!isQuiting) {
            event.preventDefault();
            // تدمير واجهة Chromium يوقف المؤقتات والرسوم والاتصالات التابعة لها؛
            // يبقى مجدول الصلاة الخفيف في عملية Electron الرئيسية فقط.
            win.destroy();
        }
    });
    win.on('closed', () => {
        win = null;
        stopDiscordClient();
        if (widgetUpdateTimer) { clearTimeout(widgetUpdateTimer); widgetUpdateTimer = null; }
        if (taskbarWidget && !taskbarWidget.isDestroyed()) taskbarWidget.close();
        taskbarWidget = null;
        stopTaskbarDhikr();
        runPrayerScheduler();
    });
    win.on('minimize', event => {
        event.preventDefault();
        if (win && !win.isDestroyed()) win.close();
    });
    return win;
}

function showMainWindow() {
    if (!hasSingleInstanceLock) return;
    if (win && !win.isDestroyed()) {
        if (win.isMinimized()) win.restore();
        win.show();
        win.focus();
    } else {
        createWindow(true);
    }
    startDiscordClient();
    if (!didCheckForUpdates) {
        didCheckForUpdates = true;
        requestUpdateCheck();
    }
}

function toggleTrayPopup() {
    if (win && !win.isDestroyed() && win.isVisible()) win.close();
    else showMainWindow();
}

function createTray() {
    const iconPath = path.join(__dirname, 'icon.png');
    if (!fs.existsSync(iconPath)) {
        console.log("⚠️ تحذير: ملف icon.png غير موجود.");
        // إنشاء tray بدون أيقونة على أي حال (nativeImage فارغة)
    }

    const icon = fs.existsSync(iconPath)
        ? require('electron').nativeImage.createFromPath(iconPath).resize({width:16,height:16})
        : require('electron').nativeImage.createEmpty();

    tray = new Tray(icon);
    tray.setToolTip('تطبيق ذَكِّرْ');

    // ── النقر الأيسر: فتح/إخفاء الـ Popup ──
    tray.on('click', () => toggleTrayPopup());

    // ── النقر الأيمن: قائمة السياق ──
    tray.on('right-click', () => {
        const menu = Menu.buildFromTemplate([
            { label: '🏠 فتح التطبيق',   click: () => showMainWindow() },
            { type: 'separator' },
            { label: '❌ إغلاق نهائي',   click: () => { isQuiting = true; app.quit(); } }
        ]);
        tray.popUpContextMenu(menu);
    });

    tray.on('double-click', () => showMainWindow());
}

// 6. نظام التحديثات (التلقائي واليدوي)
ipcMain.on('check-for-updates', (event) => {
    if (!isTrustedMainRenderer(event)) return;
    console.log("🔍 جاري التحقق من التحديثات يدوياً...");
    requestUpdateCheck();
});

autoUpdater.on('update-available', () => {
    if (win) win.webContents.send('update_available');
});

autoUpdater.on('update-not-available', () => {
    if (win) win.webContents.send('update_not_available');
});

autoUpdater.on('update-downloaded', () => {
    hasDownloadedUpdate = true;
    if (win && !win.isDestroyed()) win.webContents.send('update_downloaded', { version: autoUpdater.updateInfo?.version || '' });
});

autoUpdater.on('error', (error) => {
    console.warn('[التحديث] تعذر إكمال التحقق أو التنزيل:', error.message);
    if (win && !win.isDestroyed()) win.webContents.send('update_error');
});

ipcMain.on('restart_app', (event) => {
    if (!isTrustedMainRenderer(event)) return;
    if (hasDownloadedUpdate) autoUpdater.quitAndInstall();
});

ipcMain.on('focus-main-window', (event) => {
    if (!isTrustedMainRenderer(event)) return;
    showMainWindow();
});

ipcMain.on('close-main-window', (event) => {
    if (!isTrustedMainRenderer(event)) return;
    if (win && !win.isDestroyed()) win.close();
});

ipcMain.on('open-external-link', (event, value) => {
    if (!isTrustedMainRenderer(event)) return;
    try {
        const url = new URL(String(value));
        if (url.protocol === 'https:') require('electron').shell.openExternal(url.href);
    } catch (error) {
        console.warn('Rejected invalid external link.');
    }
});

ipcMain.on('restart-app', (event) => {
    if (!isTrustedMainRenderer(event)) return;
    if (hasDownloadedUpdate) {
        autoUpdater.quitAndInstall();
        return;
    }
    app.relaunch();
    app.exit(0);
});

// 7. تشغيل التطبيق
app.whenReady().then(() => {
    if (!hasSingleInstanceLock) return;
    loadPrayerSchedulerState();
    loadContactTicketState();
    createTray();
    startPrayerScheduler();
    powerMonitor.on('resume', runPrayerScheduler);
    const wasOpenedAtLogin = (() => {
        try { return app.getLoginItemSettings().wasOpenedAtLogin === true; }
        catch { return false; }
    })();
    if (startedFromStartup || wasOpenedAtLogin) {
        if (Notification.isSupported()) {
            const options = {
                title: 'تطبيق ذَكِّرْ يعمل في الخلفية',
                body: 'سيصلك تنبيه عند دخول أوقات الصلاة. افتح التطبيق من أيقونته بجانب الساعة.'
            };
            const iconPath = path.join(__dirname, 'icon.png');
            if (fs.existsSync(iconPath)) options.icon = iconPath;
            new Notification(options).show();
        }
    } else {
        showMainWindow();
    }
});

app.on('window-all-closed', () => {
    // يستمر مجدول الصلاة من دون واجهة أو renderer حتى يختار المستخدم "إغلاق نهائي".
});
app.on('activate', () => showMainWindow());

app.on('before-quit', () => {
    isQuiting = true;
    if (prayerSchedulerTimer) clearInterval(prayerSchedulerTimer);
    stopDiscordClient();
});

ipcMain.on('update-notify-status', (event, status) => {
    if (!isTrustedMainRenderer(event)) return;
    notificationsEnabled = status === true;
});

// عرض إشعارات سطح المكتب من عملية Electron لتفادي قيود صلاحيات إشعارات المتصفح.
ipcMain.on('show-desktop-notification', (event, payload = {}) => {
    if (!isTrustedMainRenderer(event)) return;
    if (!Notification.isSupported()) return;
    const title = typeof payload.title === 'string' ? payload.title.slice(0, 120) : 'تطبيق ذَكِّرْ';
    const body = typeof payload.body === 'string' ? payload.body.slice(0, 500) : '';
    const options = { title, body };
    const iconPath = path.join(__dirname, 'icon.png');
    if (fs.existsSync(iconPath)) options.icon = iconPath;
    new Notification(options).show();
});


// ════════════════════════════════════════════════════════════
// [منوعات] نظام الودجيت — Taskbar-Integrated Widget
// يندمج مع شريط المهام كشريط أدوات مثل عناصر ويندوز الأصلية
// ════════════════════════════════════════════════════════════

let taskbarWidget = null;           // نافذة الـ Taskbar bar
let trayWidgetIcon = null;          // أيقونة System Tray
let widgetSettings = { prayer:false, dhikr:false, ayah:false, opacity:90, font:'Tajawal', pos:'top-right', size:'medium', bg:'dark' };
let widgetUpdateTimer = null;       // [إصلاح] منع تكرار/تعليق بسبب إعادة الإنشاء السريع

function sanitizeWidgetSettings(value = {}) {
    const merged = { ...widgetSettings, ...(value && typeof value === 'object' ? value : {}) };
    const opacity = Number(merged.opacity);
    return {
        prayer: merged.prayer === true,
        dhikr: merged.dhikr === true,
        ayah: merged.ayah === true,
        opacity: Number.isFinite(opacity) ? Math.max(20, Math.min(100, Math.round(opacity))) : 90,
        font: ['Tajawal', 'Amiri'].includes(merged.font) ? merged.font : 'Tajawal',
        pos: ['top-right', 'top-left', 'bottom-right', 'bottom-left', 'center'].includes(merged.pos) ? merged.pos : 'top-right',
        size: ['small', 'medium', 'large'].includes(merged.size) ? merged.size : 'medium',
        bg: ['dark', 'glass', 'teal', 'purple', 'none'].includes(merged.bg) ? merged.bg : 'dark'
    };
}

// ── إنشاء / تحديث شريط الودجيت ──
function createTaskbarWidget(settings = {}) {
    // [ودجت المنوّعات] دمج إعدادات الواجهة (الموضع/الحجم/الخلفية) مع الإعدادات الافتراضية
    widgetSettings = sanitizeWidgetSettings(settings);

    // أغلق القديم
    if (taskbarWidget && !taskbarWidget.isDestroyed()) { taskbarWidget.close(); taskbarWidget = null; }

    const { screen } = require('electron');
    const display = screen.getPrimaryDisplay();
    const wa = display.workArea; // [إصلاح] نثبت الودجت ضمن مساحة العمل لتفادي تداخل/اختفاء
    const sw = wa.width;
    const sh = wa.height;
    const fullH  = display.bounds.height;
    const barH   = Math.max(fullH - display.workAreaSize.height, 40);   // ارتفاع الـ Taskbar الحقيقي

    // الحجم بحسب اختيار المستخدم من إعدادات المنوّعات
    let ww = 340;
    if (widgetSettings.size === 'small') ww = 260;
    else if (widgetSettings.size === 'large') ww = 420;
    const wh = Math.max(barH, 44);   // ارتفاع مناسب لشريط المهام

    // الموضع بحسب pos (X/Y) داخل workArea
    let wx;
    switch (widgetSettings.pos) {
        case 'top-left':
        case 'bottom-left':
            wx = 0;
            break;
        case 'center':
            wx = (sw - ww) / 2;
            break;
        default:
            wx = sw - ww; // يمين الشاشة
            break;
    }

    let wy;
    switch (widgetSettings.pos) {
        case 'top-right':
        case 'top-left':
            wy = 0;
            break;
        case 'center':
            wy = (sh - wh) / 2;
            break;
        default:
            wy = sh - wh; // أسفل
            break;
    }

    taskbarWidget = new BrowserWindow({
        width: ww, height: wh,
        x: Math.round(wa.x + wx), y: Math.round(wa.y + wy),
        frame: false,
        transparent: true,
        alwaysOnTop: true,
        skipTaskbar: true,
        resizable: false,
        movable: false,
        focusable: false,
        webPreferences: {
            nodeIntegration: false,
            contextIsolation: true,
            sandbox: true,
            preload: path.join(__dirname, 'widget-preload.js'),
            backgroundThrottling: false,
        }
    });

    // Windows 10/11: screen-saver level يضمن الظهور فوق الـ Taskbar
    taskbarWidget.setAlwaysOnTop(true, 'screen-saver');
    taskbarWidget.setVisibleOnAllWorkspaces(true);
    taskbarWidget.setOpacity((widgetSettings.opacity || 90) / 100);
    taskbarWidget.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(
        buildTaskbarHTML(widgetSettings, ww, wh)
    ));
    taskbarWidget.on('closed', () => { taskbarWidget = null; });
}

// [إصلاح] تحديث الودجت بشكل مؤجل (debounce) لمنع التكرار والتعليق
function scheduleWidgetRebuild(nextSettings = {}) {
    widgetSettings = sanitizeWidgetSettings(nextSettings);
    if (widgetUpdateTimer) clearTimeout(widgetUpdateTimer);
    widgetUpdateTimer = setTimeout(() => {
        widgetUpdateTimer = null;
        // إذا الودجت غير مطلوب (كل العناصر مطفأة) لا تعيد إنشاؤه
        const anyOn = ['prayer', 'dhikr', 'ayah'].some(t => widgetSettings[t]);
        if (!anyOn) return;
        createTaskbarWidget(widgetSettings);
    }, 120);
}

// ── HTML شريط الودجيت ──
function buildTaskbarHTML(settings, w, h) {
    const font = settings.font || 'Tajawal';
    const prayersData = [{n:"الفجر",h:5,m:0},{n:"الظهر",h:12,m:0},{n:"العصر",h:15,m:30},{n:"المغرب",h:18,m:0},{n:"العشاء",h:20,m:0}];
    const adhkarData  = ["سُبحان الله وبحمده","لا إله إلا الله","الله أكبر","أستغفر الله العظيم","الحمد لله رب العالمين"];
    const ayatData    = ["إِنَّ مَعَ الْعُسْرِ يُسْرًا","أَلَا بِذِكْرِ اللَّهِ تَطْمَئِنُّ الْقُلُوبُ","وَمَن يَتَّقِ اللَّهَ يَجْعَل لَّهُ مَخْرَجًا","فَإِنَّ مَعَ الْعُسْرِ يُسْرًا"];

    const items = [];
    if (settings.prayer) items.push({ id:'p', icon:'🕌', color:'rgba(0,180,181,0.25)', accentColor:'#00c5c6', label:'الصلاة' });
    if (settings.dhikr)  items.push({ id:'d', icon:'✨', color:'rgba(139,92,246,0.25)', accentColor:'#a78bfa', label:'ذكر' });
    if (settings.ayah)   items.push({ id:'a', icon:'📖', color:'rgba(245,158,11,0.25)', accentColor:'#fbbf24', label:'آية' });

    const itemsWidth = items.length > 0 ? Math.floor((w - 32) / items.length) : (w - 32);

    // [ودجت المنوّعات] لون خلفية الودجت بحسب اختيار المستخدم
    const bgMap = {
        dark:   'rgba(6,14,30,0.96)',
        glass:  'rgba(15,23,42,0.72)',
        teal:   'rgba(1,65,75,0.92)',
        purple: 'rgba(46,16,101,0.95)',
        none:   'rgba(0,0,0,0.0)'
    };
    const barBg = bgMap[settings.bg] || bgMap.dark;

    const itemsHTML = items.map(it => `
        <div style="display:flex;align-items:center;gap:8px;flex:1;padding:0 10px;border-left:1px solid rgba(255,255,255,0.06);overflow:hidden;">
            <div style="width:${h-16}px;height:${h-16}px;border-radius:${Math.round((h-16)*0.35)}px;background:${it.color};display:flex;align-items:center;justify-content:center;font-size:${Math.round(h*0.38)}px;flex-shrink:0;">${it.icon}</div>
            <div style="overflow:hidden;flex:1;">
                <div style="font-size:9px;font-weight:700;color:${it.accentColor};opacity:0.8;white-space:nowrap;">${it.label}</div>
                <div id="w-${it.id}" style="font-size:11px;font-weight:900;color:rgba(255,255,255,0.9);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;transition:opacity 0.3s ease;"></div>
            </div>
        </div>`).join('');

    return `<!DOCTYPE html><html dir="rtl"><head><meta charset="UTF-8">
    <style>
        @import url('https://fonts.googleapis.com/css2?family=Tajawal:wght@700;900&family=Amiri:wght@700&display=swap');
        *{margin:0;padding:0;box-sizing:border-box;}
        html,body{width:${w}px;height:${h}px;background:transparent;overflow:hidden;}
        .bar{
            width:100%;height:100%;
            background:${barBg};
            border-top:1.5px solid rgba(0,200,201,0.3);
            border-right:none;
            border-left:1px solid rgba(0,200,201,0.15);
            border-radius:10px 0 0 0;
            display:flex;align-items:center;
            font-family:'${font}',Tajawal,sans-serif;
            backdrop-filter:blur(30px);
            -webkit-app-region:no-drag;
            box-shadow:-4px -2px 20px rgba(0,0,0,0.5),inset 0 1px 0 rgba(255,255,255,0.04);
        }
        .close-side{
            width:28px;flex-shrink:0;height:100%;
            display:flex;align-items:center;justify-content:center;
            border-left:1px solid rgba(255,255,255,0.05);
            cursor:pointer;
        }
        .close-side:hover{background:rgba(239,68,68,0.2);}
        .close-side svg{width:10px;height:10px;opacity:0.3;transition:opacity 0.2s;}
        .close-side:hover svg{opacity:1;}
        .empty{padding:0 14px;font-size:11px;color:rgba(255,255,255,0.2);font-weight:700;}
    </style>
    </head><body><div class="bar">
        <div class="close-side" onclick="window.widgetApi.closeWidget()" title="إغلاق الودجيت">
            <svg viewBox="0 0 10 10" fill="none"><path d="M2 2l6 6M8 2l-6 6" stroke="white" stroke-width="1.5" stroke-linecap="round"/></svg>
        </div>
        ${items.length ? itemsHTML : '<div class="empty">فعّل ودجيتاً من إعدادات المنوّعات</div>'}
    </div>
    <script>
    const prayers = ${JSON.stringify(prayersData)};
    const adhkar  = ${JSON.stringify(adhkarData)};
    const ayat    = ${JSON.stringify(ayatData)};

    // ── الصلاة ──
    const pEl = document.getElementById('w-p');
    if (pEl) {
        function updP() {
            const now = new Date().getHours()*60 + new Date().getMinutes();
            const next = prayers.find(p => p.h*60+p.m > now) || prayers[0];
            const diff = (next.h*60+next.m) - now;
            const adj  = diff < 0 ? diff + 1440 : diff;
            pEl.textContent = next.n + '  ·  بعد ' + adj + 'د';
        }
        updP();
        setInterval(updP, 30000);
    }

    // ── الذكر الطائر ──
    const dEl = document.getElementById('w-d');
    if (dEl) {
        dEl.style.transition = 'opacity 0.3s';
        let di = 0;
        dEl.textContent = adhkar[0];
        setInterval(function() {
            di = (di + 1) % adhkar.length;
            dEl.style.opacity = '0';
            setTimeout(function() {
                dEl.textContent = adhkar[di];
                dEl.style.opacity = '1';
            }, 320);
        }, 7000);
    }

    // ── الآية ──
    const aEl = document.getElementById('w-a');
    if (aEl) {
        aEl.style.transition = 'opacity 0.3s';
        aEl.style.fontFamily = 'Amiri, serif';
        let ai = 0;
        aEl.textContent = ayat[0];
        setInterval(function() {
            ai = (ai + 1) % ayat.length;
            aEl.style.opacity = '0';
            setTimeout(function() {
                aEl.textContent = ayat[ai];
                aEl.style.opacity = '1';
            }, 320);
        }, 60000);   // كل دقيقة (ليست ساعة — أسرع للمشاهدة)
    }

    // تأكيد التشغيل
    console.log('[ذكّر-ودجيت] تم التحميل — prayer:', !!pEl, 'dhikr:', !!dEl, 'ayah:', !!aEl);
    </script></body></html>`;
}

// ── IPC Handlers ──
ipcMain.on('widget-launch', (event, data) => {
    if (!isTrustedMainRenderer(event)) return;
    if (!data || !['prayer', 'dhikr', 'ayah'].includes(data.type)) return;
    // [إصلاح ودجت] الضغط على بطاقة "افتح الودجت" يجب أن يفعّل نوعها حتى لا يظهر ودجت فارغ/قديم
    const merged = sanitizeWidgetSettings(data.settings);
    merged[data.type] = true;
    createTaskbarWidget(merged);
});

ipcMain.on('widget-toggle', (event, data) => {
    if (!isTrustedMainRenderer(event)) return;
    const { type, active, settings } = data || {};
    if (!['prayer', 'dhikr', 'ayah'].includes(type)) return;
    widgetSettings = sanitizeWidgetSettings({ ...(settings || {}), [type]: active === true });
    const anyOn = ['prayer','dhikr','ayah'].some(t => widgetSettings[t]);
    if (anyOn) {
        scheduleWidgetRebuild(widgetSettings);
    } else {
        // إيقاف أي تحديثات معلّقة ثم إغلاق الودجت فوراً
        if (widgetUpdateTimer) { clearTimeout(widgetUpdateTimer); widgetUpdateTimer = null; }
        if (taskbarWidget && !taskbarWidget.isDestroyed()) { taskbarWidget.close(); taskbarWidget = null; }
    }
});

ipcMain.on('taskbar-widget-close', (event) => {
    if (!isTrustedLocalAppWindow(event)) return;
    if (taskbarWidget && !taskbarWidget.isDestroyed()) { taskbarWidget.close(); taskbarWidget = null; }
    if (win && !win.isDestroyed()) win.webContents.send('widget-all-closed');
});

ipcMain.on('widget-close-self', (event) => {
    if (!isTrustedLocalAppWindow(event)) return;
    if (taskbarWidget && !taskbarWidget.isDestroyed()) { taskbarWidget.close(); taskbarWidget = null; }
});

ipcMain.on('widget-update-settings', (event, settings) => {
    if (!isTrustedMainRenderer(event)) return;
    // [ودجت المنوّعات] تحديث حي مع Debounce لمنع التكرار/التعليق
    if (!settings || typeof settings !== 'object') return;
    widgetSettings = sanitizeWidgetSettings(settings);
    // إذا الودجت مفتوح: نعيد البناء بشكل مؤجل (يطبق آخر تعديل مباشرة بدون تكرار)
    if (taskbarWidget && !taskbarWidget.isDestroyed()) {
        scheduleWidgetRebuild(widgetSettings);
    }
});
// ════════════════════════════════════════════════════════════
// [منوعات] نهاية نظام الودجيت
// ════════════════════════════════════════════════════════════

// ════════════════════════════════════════════════════════════
// [شريط المهام] نظام أذكار الـ Taskbar — Windows 10 & 11
// نافذة شفافة فوق الـ Taskbar تعرض ذكراً ويتغير تلقائياً
// ════════════════════════════════════════════════════════════

let taskbarDhikrWin  = null;
let taskbarDhikrTimer = null;

const TB_ADHKAR = {
    adhkar: ['سُبحان الله وبحمده','لا إله إلا الله','الله أكبر','أستغفر الله العظيم','الحمد لله رب العالمين','سُبحان الله العظيم وبحمده','لا حول ولا قوة إلا بالله'],
    duaa:   ['اللهم إني أعوذ بك من الهم والحزن','ربنا آتنا في الدنيا حسنة وفي الآخرة حسنة','اللهم اهدني فيمن هديت وعافني فيمن عافيت','حسبنا الله ونعم الوكيل','اللهم إني أسألك العفو والعافية'],
    ayat:   ['أَلَا بِذِكْرِ اللَّهِ تَطْمَئِنُّ الْقُلُوبُ','إِنَّ مَعَ الْعُسْرِ يُسْرًا','وَمَن يَتَّقِ اللَّهَ يَجْعَل لَّهُ مَخْرَجًا','حَسْبُنَا اللَّهُ وَنِعْمَ الْوَكِيلُ','فَإِنَّ مَعَ الْعُسْرِ يُسْرًا'],
    mixed:  ['سُبحان الله وبحمده','أَلَا بِذِكْرِ اللَّهِ تَطْمَئِنُّ الْقُلُوبُ','اللهم إني أعوذ بك من الهم والحزن','الحمد لله رب العالمين','حَسْبُنَا اللَّهُ وَنِعْمَ الْوَكِيلُ','سُبحان الله العظيم وبحمده']
};
let tbDhikrIndex = 0;
let tbDhikrList  = TB_ADHKAR.adhkar;

function buildTaskbarDhikrHTML(w, h) {
    const fs = Math.max(14, Math.round(h * 0.42));
    return `<!DOCTYPE html><html dir="rtl"><head><meta charset="UTF-8">
<style>
@import url('https://fonts.googleapis.com/css2?family=Amiri:wght@700&display=swap');
*{margin:0;padding:0;box-sizing:border-box;}
html,body{
    width:${w}px;height:${h}px;
    background:transparent;
    overflow:hidden;
    -webkit-app-region:no-drag;
}
.wrap{
    width:100%;height:100%;
    display:flex;align-items:center;justify-content:center;
    position:relative;
    gap:8px;
    padding:0 10px;
}
.txt{
    font-family:'Amiri',serif;
    font-size:${fs}px;
    font-weight:700;
    color:#d8f8f8;
    white-space:nowrap;
    overflow:hidden;
    text-overflow:ellipsis;
    max-width:${w-42}px;
    opacity:1;
    transition:opacity 0.38s ease;
    text-shadow:0 0 14px rgba(0,220,220,0.75),0 1px 3px #000c;
    -webkit-app-region:no-drag;
}
.x{
    width:16px;height:16px;
    background:transparent;border:none;
    color:rgba(255,255,255,0.22);
    font-size:10px;cursor:pointer;
    border-radius:4px;
    display:flex;align-items:center;justify-content:center;
    transition:all .15s;
    flex-shrink:0;
}
.x:hover{background:rgba(200,40,40,0.6);color:#fff;}
</style></head><body>
<div class="wrap">
    <button class="x" id="xb">✕</button>
<div class="txt" id="t">سُبحان الله وبحمده</div>
</div>
<script>
const t=document.getElementById('t');
const xb=document.getElementById('xb');
xb.onclick=()=>window.widgetApi.stopDhikr();
window.widgetApi.onDhikrText(v=>{
    t.style.opacity='0';
    setTimeout(()=>{t.textContent=v;t.style.opacity='1';},380);
});
</script></body></html>`;
}

function startTaskbarDhikr(settings = {}) {
    stopTaskbarDhikr();

    const { screen } = require('electron');
    const d   = screen.getPrimaryDisplay();
    const sw  = d.bounds.width;
    const sh  = d.bounds.height;
    const wah = d.workAreaSize.height;

    // الـ Taskbar الحقيقي أو auto-hide
    const realBarH = sh - wah;
    const h = realBarH > 8 ? realBarH : 48;  // auto-hide → نستخدم 48px
    const w = Math.min(560, Math.round(sw * 0.36));
    const x = Math.round((sw - w) / 2);
    // دائماً نضع الشريط في أسفل الشاشة — داخل الـ Taskbar أو فوقه
    const y = sh - h;
    console.log('[ذكّر-taskbar] sh=' + sh + ' wah=' + wah + ' barH=' + realBarH + ' → y=' + y + ' h=' + h);

    const content = settings.content || 'adhkar';
    const speed   = (parseInt(settings.speed) || 30) * 1000;
    tbDhikrList  = TB_ADHKAR[content] || TB_ADHKAR.adhkar;
    tbDhikrIndex = 0;

    try {
        taskbarDhikrWin = new BrowserWindow({
            width:  w,
            height: h,
            x, y,
            frame:        false,
            transparent:  true,
            alwaysOnTop:  true,
            skipTaskbar:  true,
            resizable:    false,
            movable:      false,
            focusable:    false,
            show:         false,
            hasShadow:    false,
            thickFrame:   false,
            webPreferences: {
                nodeIntegration:      false,
                contextIsolation:     true,
                sandbox:              true,
                preload: path.join(__dirname, 'widget-preload.js'),
                backgroundThrottling: false,
            }
        });

        // 'pop-up-menu' يتجاوز الـ auto-hide Taskbar على وندوز
        // 'screen-saver' للـ Taskbar العادي
        // نجرب screen-saver أولاً، ثم pop-up-menu كبديل
        taskbarDhikrWin.setAlwaysOnTop(true, 'screen-saver', 1);

        const html = buildTaskbarDhikrHTML(w, h);
        const fs   = require('fs');
        const path = require('path');
        const tmp  = path.join(app.getPath('temp'), 'zakker_tb.html');
        fs.writeFileSync(tmp, html, 'utf8');
        taskbarDhikrWin.loadFile(tmp);

        const ref = taskbarDhikrWin;
        ref.webContents.on('did-finish-load', () => {
            if (!ref || ref.isDestroyed()) return;
            console.log('[ذكّر-taskbar] showing at', x, y, w, 'x', h);
            ref.showInactive();
            ref.setAlwaysOnTop(true, 'screen-saver', 1);
            ref.setBounds({ x, y, width: w, height: h });
            // أيضاً حدّث عنوان الـ Tray إذا كان موجوداً
            if (tray) {
                try { tray.setTitle && tray.setTitle(''); } catch(e) {}
            }
            sendDhikrText();
            taskbarDhikrTimer = setInterval(() => {
                tbDhikrIndex = (tbDhikrIndex + 1) % tbDhikrList.length;
                sendDhikrText();
            }, speed);
        });

        taskbarDhikrWin.on('closed', () => { taskbarDhikrWin = null; });
    } catch(e) {
        console.error('[ذكّر-taskbar] خطأ:', e.message);
        taskbarDhikrWin = null;
    }
}

function sendDhikrText() {
    const text = tbDhikrList[tbDhikrIndex] || '';
    if (taskbarDhikrWin && !taskbarDhikrWin.isDestroyed()) {
        taskbarDhikrWin.webContents.send('tb-set', text);
    }
    // تحديث الـ Tray tooltip كنص ذكر احتياطي
    if (tray) {
        try { tray.setToolTip('ذَكِّرْ  ✦  ' + text); } catch(e) {}
    }
}

function stopTaskbarDhikr() {
    if (taskbarDhikrTimer) { clearInterval(taskbarDhikrTimer); taskbarDhikrTimer = null; }
    if (taskbarDhikrWin && !taskbarDhikrWin.isDestroyed()) { taskbarDhikrWin.close(); }
    taskbarDhikrWin = null;
}


// ── IPC handlers لشريط الأذكار ──
ipcMain.on('taskbar-dhikr-start',  (e, s) => { if (isTrustedMainRenderer(e)) startTaskbarDhikr(s); });
ipcMain.on('taskbar-dhikr-stop',   (e) => { if (isTrustedLocalAppWindow(e)) stopTaskbarDhikr(); });
ipcMain.on('taskbar-dhikr-update', (e, s) => { if (isTrustedMainRenderer(e)) startTaskbarDhikr(s); });

// ════════════════════════════════════════════════════════════
// [شريط المهام] نهاية نظام أذكار الـ Taskbar
// ════════════════════════════════════════════════════════════

// منطق التشغيل التلقائي مع الجهاز
ipcMain.on('set-auto-launch', (event, shouldAutoLaunch) => {
    if (!isTrustedMainRenderer(event)) return;
    const enabled = shouldAutoLaunch === true;
    app.setLoginItemSettings({
        openAtLogin: enabled,
        path: app.getPath('exe'),
        args: enabled ? ['--background-start'] : []
    });
    console.log(`🚀 تم تحديث حالة التشغيل التلقائي إلى: ${enabled}`);
});

ipcMain.on('update-prayer-scheduler', (event, value) => {
    if (!isTrustedMainRenderer(event)) return;
    if (!savePrayerSchedulerConfig(value)) console.warn('[تنبيهات الصلاة] تم رفض إعدادات غير صالحة.');
});

ipcMain.on('mark-prayer-notification', (event, key) => {
    if (!isTrustedMainRenderer(event)) return;
    if (typeof key !== 'string' || key.length > 128 || !/^(?:(?:adhan|iqama|custom)-.+|friday1)-\d{10,13}$/.test(key)) return;
    prayerFiredState[key] = Date.now();
    savePrayerFiredState();
});

ipcMain.handle('ulfa-profile-load', (event) => {
    if (!isTrustedMainRenderer(event)) return null;
    try {
        const profile = JSON.parse(fs.readFileSync(getSchedulerPaths().ulfa, 'utf8'));
        if (!profile || typeof profile.name !== 'string') return null;
        return { name: profile.name.slice(0, 30), avatar: isSafeUlfaAvatar(profile.avatar) ? profile.avatar : null, joinedAt: Number(profile.joinedAt) || Date.now() };
    } catch { return null; }
});

ipcMain.handle('ulfa-profile-save', (event, value) => {
    if (!isTrustedMainRenderer(event)) return { ok: false };
    const name = String(value?.name || '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 30);
    if (!name) return { ok: false };
    const profile = {
        name,
        avatar: isSafeUlfaAvatar(value?.avatar) ? value.avatar : null,
        joinedAt: Number(value?.joinedAt) || Date.now()
    };
    try {
        writeJsonAtomically(getSchedulerPaths().ulfa, profile);
        return { ok: true, profile };
    } catch (error) {
        console.warn('[ألفة] تعذر حفظ الملف الشخصي:', error.message);
        return { ok: false };
    }
});

function isSafeUlfaAvatar(value) {
    return typeof value === 'string' && value.length <= 180000 && /^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/]+=*$/.test(value);
}

// ============================================================
// [تواصل v1] نظام التواصل والدعم الفني — IPC Handlers
// ============================================================

// روم الاقتراحات المحدد مسبقاً
const SUGGESTION_CHANNEL_ID = '1464087893478871101';

// Map لتتبع القنوات الخاصة: username => channelId
const CONTACT_SUPPORT_CATEGORY = '1480214763404263484';
const contactChannels = new Map();
const contactTicketState = new Map();
let lastContactTicketAt = 0;
let lastSuggestionAt = 0;

function isDiscordSnowflake(value) {
    return typeof value === 'string' && /^\d{17,20}$/.test(value);
}

function sanitizeContactName(value) {
    return typeof value === 'string'
        ? value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 30)
        : '';
}

function getContactTicketStatePath() {
    return path.join(app.getPath('userData'), 'contact-ticket-state.json');
}

function saveContactTicketState() {
    const entries = [...contactTicketState].map(([channelId, state]) => ({
        channelId, username: state.username, archived: state.archived === true
    }));
    try { writeJsonAtomically(getContactTicketStatePath(), entries); }
    catch (error) { console.warn('[تواصل] تعذر حفظ حالة التذاكر:', error.message); }
}

function loadContactTicketState() {
    try {
        const entries = JSON.parse(fs.readFileSync(getContactTicketStatePath(), 'utf8'));
        if (!Array.isArray(entries)) return;
        for (const entry of entries.slice(-100)) {
            if (!isDiscordSnowflake(entry?.channelId)) continue;
            const username = sanitizeContactName(entry.username);
            if (!username) continue;
            const state = { username, archived: entry.archived === true };
            contactTicketState.set(entry.channelId, state);
            if (!state.archived) contactChannels.set(entry.channelId, username);
        }
    } catch { /* first run or old install without saved ticket state */ }
}

function decodeSafeContactImage(dataUrl) {
    if (typeof dataUrl !== 'string' || dataUrl.length > 7_100_000) return null;
    const match = dataUrl.match(/^data:image\/(jpeg|png|webp|gif);base64,([A-Za-z0-9+/]+={0,2})$/);
    if (!match) return null;
    const mime = match[1];
    const buffer = Buffer.from(match[2], 'base64');
    if (!buffer.length || buffer.length > 5 * 1024 * 1024) return null;
    const valid = mime === 'png'
        ? buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
        : mime === 'jpeg'
            ? buffer.length > 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff
            : mime === 'gif'
                ? buffer.subarray(0, 4).toString('ascii') === 'GIF8'
                : buffer.length > 12 && buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP';
    if (!valid) return null;
    const extension = mime === 'jpeg' ? 'jpg' : mime;
    return { attachment: buffer, name: 'attachment.' + extension };
}

async function fetchKnownContactChannel(channelId, allowArchived = false) {
    if (!isDiscordSnowflake(channelId)) return null;
    const state = contactTicketState.get(channelId);
    if (!state || (state.archived && !allowArchived)) return null;
    const channel = await client.channels.fetch(channelId);
    const expectedParent = state.archived ? CONTACT_ARCHIVE_CATEGORY : CONTACT_SUPPORT_CATEGORY;
    if (!channel || channel.type !== 0 || channel.parentId !== expectedParent) return null;
    return channel;
}

// [تواصل] إنشاء قناة خاصة جديدة باسم المستخدم + معرف الجهاز
ipcMain.on('contact-create-channel', async (event, data) => {
    if (!isTrustedMainRenderer(event)) return;
    const username = sanitizeContactName(data?.username);
    const avatar = data?.avatarData ? decodeSafeContactImage(data.avatarData) : null;
    if (!username || Date.now() - lastContactTicketAt < 180000 || [...contactTicketState.values()].some(ticket => !ticket.archived)) {
        event.reply('contact-channel-created', { channelId: null, error: 'تعذر إنشاء التذكرة الآن' });
        return;
    }
    lastContactTicketAt = Date.now();
    try {
        // [إصلاح] fetch() بدل cache.first() لضمان جلب الـ guild حتى بعد بدء التشغيل
        const guildsCollection = await client.guilds.fetch();
        if (!guildsCollection || guildsCollection.size === 0) {
            event.reply('contact-channel-created', { channelId: null, error: 'لا يوجد سيرفر متصل' });
            return;
        }
        const guildData = guildsCollection.first();
        const guild     = await client.guilds.fetch(guildData.id);

        // اسم القناة: اسم المستخدم + جزء من hostname للتمييز
        const os           = require('os');
        const autoDeviceId = os.hostname(); // [v2] الاسم الكامل من النظام
        const usernameSlug = username.toLowerCase().replace(/\s+/gu, '-').replace(/[^\p{L}\p{N}-]/gu, '').replace(/-+/g, '-').slice(0, 20) || 'user';
        const deviceSuffix = os.hostname().slice(0, 8).toUpperCase();
        const channelName = `${usernameSlug}-${deviceSuffix}`.slice(0, 30);

        // إنشاء القناة كـ text channel داخل الكاتقوري المخصص للدعم
        const channel = await guild.channels.create({
            name:   channelName,
            type:   0,        // GUILD_TEXT
            parent: CONTACT_SUPPORT_CATEGORY,
            topic:  `قناة دعم خاصة بـ ${username} | ${new Date().toLocaleDateString('ar-SA')}`
        });

        // رسالة الترحيب — اسم الجهاز الحقيقي من النظام فقط
        const welcomeMsg = {
            content: `📬 **طلب دعم جديد**\n👤 **الاسم:** ${username}\n🖥️ **اسم الجهاز:** ${autoDeviceId}\n⏰ **الوقت:** ${new Date().toLocaleString('ar-SA')}\n\n> للإغلاق اكتب \`/اغلاق\``,
            allowedMentions: { parse: [] }
        };
        if (avatar) welcomeMsg.files = [avatar];
        await channel.send(welcomeMsg);
        contactChannels.set(channel.id, username);
        contactTicketState.set(channel.id, { username, archived: false });
        saveContactTicketState();

        console.log(`✅ [تواصل] تم إنشاء قناة خاصة: ${channelName} (${channel.id})`);
        event.reply('contact-channel-created', { channelId: channel.id });

    } catch (err) {
        console.error('❌ [تواصل] فشل إنشاء القناة:', err.message);
        event.reply('contact-channel-created', { channelId: null, error: err.message });
    }
});

// [تواصل] إرسال رسالة نصية في القناة الخاصة
ipcMain.on('contact-send-message', async (event, data) => {
    if (!isTrustedMainRenderer(event)) return;
    const channelId = data?.channelId;
    const username = contactChannels.get(channelId);
    const content = typeof data?.content === 'string' ? data.content.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, 1800) : '';
    if (!username || !content) return;
    try {
        const channel = await fetchKnownContactChannel(channelId);
        if (channel) await channel.send({ content: `**[${username}]:** ${content}`, allowedMentions: { parse: [] } });
    } catch (err) {
        console.error('❌ [تواصل] فشل إرسال الرسالة:', err.message);
    }
});

// [تواصل] إرسال صورة في القناة الخاصة
ipcMain.on('contact-send-image', async (event, data) => {
    if (!isTrustedMainRenderer(event)) return;
    const channelId = data?.channelId;
    const username = contactChannels.get(channelId);
    const image = decodeSafeContactImage(data?.imageData);
    if (!username || !image) return;
    try {
        const channel = await fetchKnownContactChannel(channelId);
        if (channel) await channel.send({ content: `**[${username}]** أرسل صورة:`, files: [image], allowedMentions: { parse: [] } });
    } catch (err) {
        console.error('❌ [تواصل] فشل إرسال الصورة:', err.message);
    }
});

// [تواصل] إرسال اقتراح لروم الاقتراحات المحدد
ipcMain.on('contact-send-suggestion', async (event, data) => {
    if (!isTrustedMainRenderer(event)) return;
    const username = sanitizeContactName(data?.username);
    const content = typeof data?.content === 'string' ? data.content.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, 1500) : '';
    const image = data?.imageData ? decodeSafeContactImage(data.imageData) : null;
    if (!username || !content || Date.now() - lastSuggestionAt < 15000) return;
    lastSuggestionAt = Date.now();
    try {
        const channel = await client.channels.fetch(SUGGESTION_CHANNEL_ID);
        if (!channel) return;

        const msgOptions = {
            content: `💡 **اقتراح جديد**\n👤 **من:** ${username}\n📝 **الاقتراح:**\n${content}`,
            allowedMentions: { parse: [] }
        };
        if (image) msgOptions.files = [image];
        await channel.send(msgOptions);
        console.log(`✅ [تواصل] تم إرسال اقتراح من: ${username}`);
    } catch (err) {
        console.error('❌ [تواصل] فشل إرسال الاقتراح:', err.message);
    }
});
// [تواصل v2] دالة مشتركة لأرشفة قناة الدعم (تُستدعى من زر المستخدم أو /اغلاق)
const CONTACT_ARCHIVE_CATEGORY = '1480216787143626872'; // كاتقوري الأرشيف

async function waitForDiscordReady(timeoutMs = 20000) {
    if (client.isReady()) return true;
    const waitingClient = client;
    return new Promise(resolve => {
        let settled = false;
        const finish = ready => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            waitingClient.removeListener('ready', onReady);
            resolve(ready);
        };
        const onReady = () => finish(true);
        const timer = setTimeout(() => finish(false), timeoutMs);
        timer.unref?.();
        waitingClient.once('ready', onReady);
    });
}

async function contactReadTicket(channel) {
    const fetched = await channel.messages.fetch({ limit: 100 });
    const sorted = [...fetched.values()].sort((a, b) => a.createdTimestamp - b.createdTimestamp);
    const closed = channel.parentId === CONTACT_ARCHIVE_CATEGORY || sorted.some(message =>
        message.author.bot && /^🔒\s*\*\*تم إغلاق هذه التذكرة وأرشفتها\./u.test(message.content || '')
    );
    const messages = [];

    for (const message of sorted) {
        const content = String(message.content || '').trim();
        if (!content || content === '/اغلاق' || /^🔒\s*\*\*تم إغلاق هذه التذكرة وأرشفتها\./u.test(content)) continue;
        const userMatch = content.match(/^\*\*\[([^\]]{1,40})\]:\*\*\s*([\s\S]*)$/u);
        if (message.author.bot && !userMatch) continue;
        const displayContent = userMatch ? userMatch[2].trim() : content;
        if (!displayContent) continue;
        messages.push({
            name: userMatch ? userMatch[1] : (message.member?.displayName || message.author.globalName || message.author.username || 'الدعم'),
            avatar: message.author.bot ? null : message.author.displayAvatarURL({ size: 64 }),
            content: displayContent.slice(0, 2000),
            type: 'text',
            isUser: !!userMatch,
            ts: message.createdTimestamp
        });
    }
    return { messages: messages.slice(-100), closed };
}

async function contactArchiveChannel(channel) {
    if (!contactChannels.has(channel.id) || channel.parentId !== CONTACT_SUPPORT_CATEGORY) return;
    try {
        // نقل القناة للكاتقوري الأرشيف
        await channel.setParent(CONTACT_ARCHIVE_CATEGORY, { lockPermissions: false });
        await channel.send('🔒 **تم إغلاق هذه التذكرة وأرشفتها.**').catch(err => {
            console.warn('[تواصل] أُرشفت القناة لكن تعذر إرسال علامة الإغلاق:', err.message);
        });
        // إزالة القناة من الـ Map
        contactChannels.delete(channel.id);
        const ticket = contactTicketState.get(channel.id);
        if (ticket) {
            contactTicketState.set(channel.id, { ...ticket, archived: true });
            saveContactTicketState();
        }
        // إبلاغ التطبيق بعد اكتمال الأرشفة حتى يتمكن من حفظ الردود في سجل التذاكر.
        if (win && !win.isDestroyed()) win.webContents.send('contact-chat-closed', { channelId: channel.id });
        console.log(`✅ [تواصل] تم أرشفة القناة: ${channel.name}`);
    } catch (err) {
        console.error('❌ [تواصل] فشل أرشفة القناة:', err.message);
    }
}

// [تواصل v2] إغلاق التذكرة من طرف المستخدم (زر "إنهاء المحادثة")
ipcMain.on('contact-close-channel', async (event, data) => {
    if (!isTrustedMainRenderer(event)) return;
    const channelId = data?.channelId;
    try {
        const channel = await fetchKnownContactChannel(channelId);
        if (channel) await contactArchiveChannel(channel);
    } catch (err) {
        console.error('❌ [تواصل] فشل إغلاق القناة:', err.message);
    }
});
// [تواصل v3] استعادة القناة المفتوحة عند إعادة تشغيل التطبيق
ipcMain.on('contact-restore-channel', async (event, data) => {
    if (!isTrustedMainRenderer(event)) return;
    const channelId = data?.channelId;
    if (contactChannels.has(channelId) && contactTicketState.get(channelId)?.archived === false) return;
    try {
        const state = contactTicketState.get(channelId);
        let channel = state && !state.archived ? await fetchKnownContactChannel(channelId) : null;
        if (!channel && isDiscordSnowflake(channelId)) {
            const candidate = await client.channels.fetch(channelId);
            const suffix = require('os').hostname().slice(0, 8).toUpperCase();
            if (candidate?.type === 0 && candidate.parentId === CONTACT_SUPPORT_CATEGORY && candidate.name.endsWith('-' + suffix)) {
                const username = sanitizeContactName(data?.username || 'مستخدم');
                channel = candidate;
                contactTicketState.set(channelId, { username, archived: false });
                saveContactTicketState();
            }
        }
        if (channel) {
            contactChannels.set(channelId, contactTicketState.get(channelId)?.username || 'مستخدم');
            console.log(`✅ [تواصل] تم استعادة القناة المفتوحة: ${channelId}`);
        }
    } catch (error) {
        console.warn('[تواصل] تعذرت استعادة التذكرة:', error.message);
    }
});

// [تواصل v4] مزامنة الرسائل الجديدة من Discord عند إعادة تشغيل التطبيق
// [تواصل v7] مزامنة كاملة — آخر 3 أيام أو آخر 100 رسالة، مرتبة قديم→حديث
ipcMain.on('contact-sync-messages', async (event, data) => {
    if (!isTrustedMainRenderer(event)) return;
    const channelId = data?.channelId;
    try {
        if (!await waitForDiscordReady()) {
            event.reply('contact-synced-messages', { channelId, messages: [], closed: false, error: true });
            return;
        }
        const channel = await fetchKnownContactChannel(channelId);
        if (!channel) {
            event.reply('contact-synced-messages', { channelId, messages: [], closed: true });
            return;
        }
        const result = await contactReadTicket(channel);
        console.log('[تواصل] مزامنة ' + result.messages.length + ' رسالة من ' + channelId);
        event.reply('contact-synced-messages', { channelId, ...result });

    } catch (err) {
        console.error('❌ [تواصل] فشل مزامنة الرسائل:', err.message);
        event.reply('contact-synced-messages', { channelId, messages: [], closed: false });
    }
});

ipcMain.on('contact-sync-history-ticket', async (event, data) => {
    if (!isTrustedMainRenderer(event)) return;
    const channelId = data?.channelId;
    try {
        if (!isDiscordSnowflake(channelId)) return;
        if (!await waitForDiscordReady()) {
            event.reply('contact-history-synced', { channelId, messages: [], closed: false, error: true });
            return;
        }
        let channel = await fetchKnownContactChannel(channelId, true);
        if (!channel && !contactTicketState.has(channelId)) {
            const candidate = await client.channels.fetch(channelId);
            const suffix = require('os').hostname().slice(0, 8).toUpperCase();
            if (candidate?.type === 0 && candidate.parentId === CONTACT_ARCHIVE_CATEGORY && candidate.name.endsWith('-' + suffix)) {
                channel = candidate;
                contactTicketState.set(channelId, { username: 'مستخدم', archived: true });
                saveContactTicketState();
            }
        }
        if (!channel) {
            event.reply('contact-history-synced', { channelId, messages: [], closed: true });
            return;
        }
        event.reply('contact-history-synced', { channelId, ...(await contactReadTicket(channel)) });
    } catch (error) {
        console.warn('[تواصل] تعذرت مزامنة تذكرة من السجل:', error.message);
        event.reply('contact-history-synced', { channelId, messages: [], closed: false, error: true });
    }
});

// [تواصل v6] إشعار Windows — فقط إذا النافذة مخفية أو مب في المقدمة
ipcMain.on('contact-notify-user', (event, data) => {
    if (!isTrustedMainRenderer(event)) return;
    const notFocused = !win || !win.isVisible() || !win.isFocused();
    if (!notFocused) return; // التطبيق مفتوح وفي المقدمة — لا إشعار
    const nIcon = path.join(__dirname, 'icon.png');
    const nOpts = {
        title: '💬 رسالة جديدة من فريق الدعم',
        body:  typeof data?.preview === 'string' ? data.preview.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 180) : 'لديك رسالة جديدة من الدعم الفني'
    };
    if (fs.existsSync(nIcon)) nOpts.icon = nIcon;
    new Notification(nOpts).show();
});

// ── نهاية [تواصل v4] ──

// ══════════════════════════════════════════════════════
// نظام "ما نعمل عليه الآن" — روم التحديثات
// ══════════════════════════════════════════════════════
const WIP_CHANNEL_ID = '1506117675481567292';
let wipLatestText = 'لا يوجد شيء نعمل عليه الآن';
let wipLatestTime = Date.now();

// استقبال /تحديث من روم التحديثات
onDiscord('messageCreate', async (message) => {
    if (message.channelId !== WIP_CHANNEL_ID) return;
    if (message.author.bot) return;
    if (!message.content.startsWith('/تحديث')) return;

    const newText = message.content.replace('/تحديث', '').trim() || 'لا يوجد شيء نعمل عليه الآن';
    wipLatestText = newText;
    wipLatestTime = message.createdTimestamp;

    // إبلاغ جميع النوافذ المفتوحة
    if (win) {
        win.webContents.send('wip-update', { text: wipLatestText, time: wipLatestTime });
    }
    console.log(`✅ [WIP] تحديث: ${wipLatestText}`);
});

async function registerUlfaSlashCommands() {
    try {
        const channel = await client.channels.fetch(ULFA_CHANNEL_ID_MAIN);
        if (!channel?.guildId) return;
        const guild = await client.guilds.fetch(channel.guildId);
        const commands = [
            { name: 'mute', name_localizations: { ar: 'كتم' }, description: 'Mute an app device', description_localizations: { ar: 'كتم جهاز من تطبيق ألفة' }, options: [{ type: 3, name: 'device', name_localizations: { ar: 'الجهاز' }, description: 'Computer name', description_localizations: { ar: 'اسم جهاز الكمبيوتر' }, required: true }] },
            { name: 'unmute', name_localizations: { ar: 'فك' }, description: 'Unmute an app device', description_localizations: { ar: 'فك كتم جهاز من تطبيق ألفة' }, options: [{ type: 3, name: 'device', name_localizations: { ar: 'الجهاز' }, description: 'Computer name', description_localizations: { ar: 'اسم جهاز الكمبيوتر' }, required: true }] }
        ];
        const existing = await guild.commands.fetch();
        for (const command of commands) {
            const found = existing.find(item => item.name === command.name);
            if (found) await guild.commands.edit(found.id, command);
            else await guild.commands.create(command);
        }
    } catch (error) {
        console.error('[ألفة] تعذر تسجيل أوامر Discord:', error.message);
    }
}

onDiscord('ready', registerUlfaSlashCommands);

onDiscord('interactionCreate', async (interaction) => {
    if (!interaction.isChatInputCommand() || !['mute', 'unmute'].includes(interaction.commandName)) return;
    const channel = await client.channels.fetch(ULFA_CHANNEL_ID_MAIN).catch(() => null);
    if (!channel || interaction.guildId !== channel.guildId) return;
    const member = await interaction.guild.members.fetch(interaction.user.id).catch(() => null);
    if (!member || !canModerateUlfa({ member })) {
        await interaction.reply({ content: '⛔ هذا الأمر للمشرفين فقط (إدارة الرسائل أو الأعضاء).', ephemeral: true });
        return;
    }
    const device = interaction.options.getString('device', true).trim().slice(0, 100);
    const key = normalizeDeviceName(device);
    if (!key) {
        await interaction.reply({ content: 'أدخل اسم جهاز صحيحاً.', ephemeral: true });
        return;
    }
    await interaction.deferReply({ ephemeral: true });
    if (interaction.commandName === 'mute') {
        const details = { device, reason: 'manual', mutedAt: Date.now(), moderatorId: interaction.user.id };
        ulfaMutedDevices.set(key, details);
        saveUlfaMutes();
        publishLocalMuteState(key, true, details);
        await sendUlfaModerationLog({ ...details, action: 'manual-mute' }, true);
        await interaction.editReply({ content: `✅ تم كتم الجهاز: \`${device.replace(/[`@]/g, '')}\`` });
    } else {
        ulfaMutedDevices.delete(key);
        saveUlfaMutes();
        publishLocalMuteState(key, false, { device });
        await sendUlfaModerationLog({ device, action: 'manual-unmute', reason: 'تم فك الكتم بواسطة مشرف', at: Date.now() }, true);
        await interaction.editReply({ content: `✅ تم فك الكتم عن الجهاز: \`${device.replace(/[`@]/g, '')}\`` });
    }
});

// إرسال آخر WIP عند الطلب
ipcMain.on('get-wip', (event) => {
    if (!isTrustedMainRenderer(event)) return;
    event.reply('wip-update', { text: wipLatestText, time: wipLatestTime });
});

// جلب آخر رسالة /تحديث عند بدء التشغيل
onDiscord('ready', async () => {
    try {
        const channel = await client.channels.fetch(WIP_CHANNEL_ID);
        if (!channel) return;
        const msgs = await channel.messages.fetch({ limit: 50 });
        const wipMsg = [...msgs.values()]
            .filter(m => !m.author.bot && m.content.startsWith('/تحديث'))
            .sort((a,b) => b.createdTimestamp - a.createdTimestamp)[0];
        if (wipMsg) {
            wipLatestText = wipMsg.content.replace('/تحديث', '').trim() || 'لا يوجد شيء نعمل عليه الآن';
            wipLatestTime = wipMsg.createdTimestamp;
            console.log(`✅ [WIP] تم استرجاع: ${wipLatestText}`);
        }
        // إبلاغ النافذة بعد ثانيتين (لإتاحة الوقت للتحميل)
        setTimeout(() => {
            if (win) win.webContents.send('wip-update', { text: wipLatestText, time: wipLatestTime });
        }, 2000);
    } catch(e) {
        console.error('❌ [WIP] فشل جلب آخر تحديث:', e.message);
    }
});

// إرسال WIP عند تحميل النافذة
ipcMain.on('page-loaded', (event) => {
    if (!isTrustedMainRenderer(event)) return;
    if (win) win.webContents.send('wip-update', { text: wipLatestText, time: wipLatestTime });
});

// ══════════════════════════════════════════════════════
// ألفة v2 — شات المجتمع عبر ديسكورد
// ══════════════════════════════════════════════════════
const ULFA_CHANNEL_ID_MAIN = '1506120448419823726';

const ULFA_MODERATION_LOG_CHANNEL_ID = '1553476263996563527';
const ULFA_MUTE_STORE_PATH = path.join(app.getPath('userData'), 'ulfa-muted-devices.json');
const ULFA_LOG_OUTBOX_PATH = path.join(app.getPath('userData'), 'ulfa-log-outbox.json');
const ULFA_PROFANITY_WORDS = [
    'كس', 'كسم', 'زب', 'زبي', 'طيز', 'شرموط', 'شرموطة', 'قحبة', 'قحبه',
    'عاهر', 'عاهرة', 'منيوك', 'منيوكة', 'متناك', 'متناكة', 'خول', 'قواد',
    'غبي', 'حقير', 'وسخ', 'قذر', 'يا كلب', 'يا حمار', 'يا حيوان',
    'كل زق', 'كلزق', 'كل خرا', 'كل الخرا', 'خرا عليك', 'يا زق', 'زقك',
    'يا ابن الكلب', 'ابن الكلب', 'يا ابن القحبة', 'يا عرص', 'عرص', 'يا زبالة',
    'يا تافه', 'تفوو عليك', 'انقلع', 'انقلع من وجهي', 'روح انقلع',
    'يلعن امك', 'يلعن ابوك', 'يلعن دينك', 'تفو عليك', 'fuck you', 'fucking', 'shit', 'bitch', 'asshole', 'bastard'
];

function normalizeUlfaText(value) {
    return String(value || '')
        .normalize('NFKC')
        .replace(/[\u0610-\u061A\u064B-\u065F\u0670\u06D6-\u06ED\u0640]/g, '')
        .replace(/[أإآٱ]/g, 'ا')
        .replace(/ى/g, 'ي')
        .replace(/ة/g, 'ه')
        .replace(/(.)\1{1,}/gu, '$1')
        .toLowerCase();
}

function findUlfaProfanity(text) {
    const normalized = normalizeUlfaText(text);
    for (const word of ULFA_PROFANITY_WORDS) {
        const parts = normalizeUlfaText(word).trim().split(/\s+/).filter(Boolean);
        const pattern = parts.map(part => [...part].map(char => char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[\\s\\p{P}\\p{S}]*')).join('[\\s\\p{P}\\p{S}]+');
        const matcher = new RegExp(`(?<![\\p{L}\\p{N}])${pattern}(?![\\p{L}\\p{N}])`, 'iu');
        if (matcher.test(normalized)) return word;
    }
    return null;
}

function normalizeDeviceName(value) {
    return String(value || '').normalize('NFKC').replace(/[\u0000-\u001F\u007F]/g, '').trim().toLocaleUpperCase('en-US').slice(0, 100);
}

const ulfaMutedDevices = new Map();
let ulfaLogOutbox = [];
try {
    const savedOutbox = JSON.parse(fs.readFileSync(ULFA_LOG_OUTBOX_PATH, 'utf8'));
    if (Array.isArray(savedOutbox)) ulfaLogOutbox = savedOutbox.slice(-100);
} catch (error) {
    if (error.code !== 'ENOENT') console.warn('[ألفة] تعذر تحميل سجل الإرسال المؤجل:', error.message);
}

function saveUlfaLogOutbox() {
    try {
        fs.mkdirSync(path.dirname(ULFA_LOG_OUTBOX_PATH), { recursive: true });
        const tempPath = ULFA_LOG_OUTBOX_PATH + '.tmp';
        fs.writeFileSync(tempPath, JSON.stringify(ulfaLogOutbox.slice(-100)), { encoding: 'utf8', mode: 0o600 });
        fs.renameSync(tempPath, ULFA_LOG_OUTBOX_PATH);
    } catch (error) {
        console.error('[ألفة] تعذر حفظ سجل الإرسال المؤجل:', error.message);
    }
}

function loadUlfaMutes() {
    try {
        const stored = JSON.parse(fs.readFileSync(ULFA_MUTE_STORE_PATH, 'utf8'));
        if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return;
        for (const [device, details] of Object.entries(stored)) {
            const key = normalizeDeviceName(device);
            if (key && details && typeof details === 'object') ulfaMutedDevices.set(key, details);
        }
    } catch (error) {
        if (error.code !== 'ENOENT') console.warn('[ألفة] تعذر تحميل قائمة الميوت:', error.message);
    }
}

function saveUlfaMutes() {
    try {
        fs.mkdirSync(path.dirname(ULFA_MUTE_STORE_PATH), { recursive: true });
        const tempPath = ULFA_MUTE_STORE_PATH + '.tmp';
        fs.writeFileSync(tempPath, JSON.stringify(Object.fromEntries(ulfaMutedDevices), null, 2), { encoding: 'utf8', mode: 0o600 });
        fs.renameSync(tempPath, ULFA_MUTE_STORE_PATH);
    } catch (error) {
        console.error('[ألفة] تعذر حفظ قائمة الميوت:', error.message);
    }
}

function canModerateUlfa(message) {
    const permissions = message.member && message.member.permissions;
    return !!permissions && (
        permissions.has(PermissionFlagsBits.Administrator) ||
        permissions.has(PermissionFlagsBits.ManageMessages) ||
        permissions.has(PermissionFlagsBits.ModerateMembers)
    );
}

async function deliverUlfaModerationLog(details, syncAutoMute = false) {
    try {
        if (!client.isReady()) throw new Error('البوت غير متصل');
        const channel = await client.channels.fetch(ULFA_MODERATION_LOG_CHANNEL_ID);
        if (!channel || !channel.isTextBased() || !channel.send) throw new Error('قناة سجل ألفة غير متاحة للبوت');
        const eventData = {
            device: String(details.device || '').slice(0, 100),
            action: details.action,
            reason: details.reason || '',
            word: details.word || '',
            at: Number(details.at) || Date.now()
        };
        const marker = syncAutoMute
            ? `ULFA_MUTE_EVENT_V1 ${Buffer.from(JSON.stringify(eventData)).toString('base64')}\n`
            : '';
        const eventName = eventData.action === 'automatic-mute' ? 'ميوت تلقائي' :
            eventData.action === 'manual-mute' ? 'ميوت يدوي' : 'فك الميوت';
        const safeText = String(details.text || '').replace(/@/g, '@\u200b').slice(0, 1200);
        const safeDevice = eventData.device.replace(/[`@]/g, '');
        const lines = [
            `${marker}🛡️ **سجل ألفة — ${eventName}**`,
            `**الجهاز:** \`${safeDevice}\``,
            eventData.word ? `**الكلمة المرصودة:** ${eventData.word}` : '',
            eventData.reason ? `**السبب:** ${eventData.reason}` : '',
            safeText ? `**الرسالة:** ${safeText}` : '',
            `**الوقت:** <t:${Math.floor(eventData.at / 1000)}:F>`
        ].filter(Boolean).join('\n');
        await channel.send({ content: lines.slice(0, 1900), allowedMentions: { parse: [] } });
        return true;
    } catch (error) {
        console.error('[ألفة] تعذر إرسال سجل الميوت:', error.message);
        return false;
    }
}

async function sendUlfaModerationLog(details, syncAutoMute = false) {
    for (let attempt = 0; attempt < 3; attempt++) {
        if (await deliverUlfaModerationLog(details, syncAutoMute)) return true;
        if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 700 * (attempt + 1)));
    }
    ulfaLogOutbox.push({ details, syncAutoMute });
    ulfaLogOutbox = ulfaLogOutbox.slice(-100);
    saveUlfaLogOutbox();
    return false;
}

async function flushUlfaLogOutbox() {
    while (ulfaLogOutbox.length) {
        const pending = ulfaLogOutbox[0];
        if (!await deliverUlfaModerationLog(pending.details, pending.syncAutoMute)) break;
        ulfaLogOutbox.shift();
        saveUlfaLogOutbox();
    }
}

onDiscord('ready', () => { void flushUlfaLogOutbox(); });

function publishLocalMuteState(deviceKey, muted, details = {}) {
    const currentDevice = normalizeDeviceName(require('os').hostname());
    if (!win || currentDevice !== deviceKey) return;
    win.webContents.send(muted ? 'ulfa-muted' : 'ulfa-unmuted', details);
}

function applyUlfaMuteEvent(eventData) {
    if (!eventData || !['automatic-mute', 'manual-mute', 'manual-unmute'].includes(eventData.action)) return;
    const key = normalizeDeviceName(eventData.device);
    if (!key) return;
    const details = {
        device: String(eventData.device).slice(0, 100),
        reason: eventData.action === 'automatic-mute' ? 'automatic' : 'manual',
        word: String(eventData.word || '').slice(0, 80),
        mutedAt: Number(eventData.at) || Date.now()
    };
    if (eventData.action === 'manual-unmute') ulfaMutedDevices.delete(key);
    else ulfaMutedDevices.set(key, details);
    saveUlfaMutes();
    publishLocalMuteState(key, eventData.action !== 'manual-unmute', details);
}

async function syncRecentUlfaMuteEvents() {
    try {
        const channel = await client.channels.fetch(ULFA_MODERATION_LOG_CHANNEL_ID);
        if (!channel?.messages?.fetch) return;
        const messages = await channel.messages.fetch({ limit: 100 });
        const ordered = [...messages.values()].sort((a, b) => a.createdTimestamp - b.createdTimestamp);
        for (const message of ordered) {
            if (!message.author.bot) continue;
            const marker = (message.content || '').match(/^ULFA_MUTE_EVENT_V1\s+([A-Za-z0-9+/=]+)/);
            if (!marker) continue;
            try {
                applyUlfaMuteEvent(JSON.parse(Buffer.from(marker[1], 'base64').toString('utf8')));
            } catch (error) {
                console.warn('[ألفة] تعذر استعادة حدث كتم سابق:', error.message);
            }
        }
    } catch (error) {
        console.warn('[ألفة] تعذرت مزامنة آخر قرارات الكتم:', error.message);
    }
}

onDiscord('ready', () => { void syncRecentUlfaMuteEvents(); });

loadUlfaMutes();

// استقبال رسائل ألفة من التطبيق
ipcMain.on('ulfa-send-message', async (event, data) => {
    if (!isTrustedMainRenderer(event)) return;
    if (!data || typeof data !== 'object') return;
    const template = ULFA_QUICKCHAT_LIBRARY.find(item => item.id === String(data.templateId || ''));
    if (!template) {
        if (win && !win.isDestroyed()) win.webContents.send('ulfa-new-message', {
            name: 'النظام', avatar: null, text: 'اختر رسالة من مكتبة QuickChat لإرسالها.', isImage: false, isMine: true
        });
        return;
    }
    const { name } = data;
    const text = template.text;
    const os = require('os');
    const actualDevice = os.hostname();
    const deviceKey = normalizeDeviceName(actualDevice);

    // فحص الكتم
    if (ulfaMutedDevices.has(deviceKey)) {
        // المكتوم لا يمكنه الإرسال — نبلّغه
        if (win) win.webContents.send('ulfa-muted', ulfaMutedDevices.get(deviceKey));
        return;
    }

    const matchedWord = typeof text === 'string' ? findUlfaProfanity(text) : null;
    if (matchedWord) {
        const muteDetails = { device: actualDevice, reason: 'automatic', word: matchedWord, mutedAt: Date.now() };
        ulfaMutedDevices.set(deviceKey, muteDetails);
        saveUlfaMutes();
        publishLocalMuteState(deviceKey, true, muteDetails);
        console.warn(`⚠️ [ألفة] ميوت تلقائي للجهاز ${actualDevice} بسبب كلمة مخالفة.`);
        void sendUlfaModerationLog({ ...muteDetails, action: 'automatic-mute', text }, true);
        return;
    }

    try {
        const channel = await client.channels.fetch(ULFA_CHANNEL_ID_MAIN);
        if (!channel) return;
        const safeName = String(name || 'مستخدم').replace(/[@`*\[\]\r\n]/g, '').trim().slice(0, 30) || 'مستخدم';
        await channel.send({
            content: `**[${safeName}]:** ${text}\n> 🖥️ \`${actualDevice}\``,
            allowedMentions: { parse: [] }
        });
    } catch(e) {
        console.error('❌ [ألفة] فشل إرسال:', e.message);
    }
});

ipcMain.on('ulfa-check-mute', (event) => {
    if (!isTrustedMainRenderer(event)) return;
    const deviceKey = normalizeDeviceName(require('os').hostname());
    const details = ulfaMutedDevices.get(deviceKey);
    publishLocalMuteState(deviceKey, !!details, details || {});
});

// استقبال رسائل من روم ألفة وبثها لجميع المستخدمين
onDiscord('messageCreate', async (message) => {
    if (message.channelId !== ULFA_CHANNEL_ID_MAIN) return;
    if (!message.author.bot) return; // كل الرسائل تأتي من البوت بصيغة **[اسم]:**

    // ألفة تدعم الرسائل الجاهزة النصية فقط. احذف المرفقات القديمة التي قد ترسلها
    // نسخة عميل أقدم حتى لا تظهر الصور في الغرفة بعد تعطيل الإرسال من الواجهة.
    if (message.attachments.size > 0) {
        if (message.author.id === client.user?.id) await message.delete().catch(() => {});
        return;
    }

    const content = message.content || '';
    // استخراج اسم المرسل من صيغة **[اسم]:** نص
    const match = content.match(/^\*\*\[(.+?)\](?::)?\*\*\s*([\s\S]*)/);
    if (!match) return;

    const senderName = match[1].trim();
    const msgBody    = match[2] ? match[2].replace(/\n>.*$/gm,'').trim() : '';

    if (msgBody) {
        if (win) win.webContents.send('ulfa-new-message', {
            name: senderName, avatar: null, text: msgBody, isImage: false, isMine: false
        });
    }
});

// ── مزامنة قرارات الميوت وأوامر المشرفين عبر ديسكورد ──
onDiscord('messageCreate', async (message) => {
    if (message.author.bot && message.channelId === ULFA_MODERATION_LOG_CHANNEL_ID) {
        const marker = (message.content || '').match(/^ULFA_MUTE_EVENT_V1\s+([A-Za-z0-9+/=]+)/);
        if (!marker) return;
        try {
            applyUlfaMuteEvent(JSON.parse(Buffer.from(marker[1], 'base64').toString('utf8')));
        } catch (error) {
            console.warn('[ألفة] تعذر قراءة قرار الميوت من قناة السجل:', error.message);
        }
        return;
    }
    if (message.channelId !== ULFA_CHANNEL_ID_MAIN || message.author.bot) return;

    const match = (message.content || '').trim().match(/^\/(كتم|فك(?:\s+(?:الميوت|كتم))?)\s*(.*)$/u);
    if (!match) return;
    if (!canModerateUlfa(message)) {
        await message.reply({ content: '⛔ هذا الأمر للمشرفين فقط (إدارة الرسائل أو الأعضاء).', allowedMentions: { repliedUser: false } });
        return;
    }

    const action = match[1].startsWith('كتم') ? 'mute' : 'unmute';
    const device = match[2].trim().slice(0, 100);
    const key = normalizeDeviceName(device);
    if (!key) {
        await message.reply({ content: action === 'mute' ? 'استخدم: `/كتم اسم-الجهاز`' : 'استخدم: `/فك الميوت اسم-الجهاز`', allowedMentions: { repliedUser: false } });
        return;
    }

    if (action === 'mute') {
        const details = { device, reason: 'manual', mutedAt: Date.now(), moderatorId: message.author.id };
        ulfaMutedDevices.set(key, details);
        saveUlfaMutes();
        publishLocalMuteState(key, true, details);
        await sendUlfaModerationLog({ ...details, action: 'manual-mute' }, true);
        await message.reply({ content: `✅ تم كتم الجهاز: \`${device.replace(/[`@]/g, '')}\``, allowedMentions: { repliedUser: false } });
        console.log(`[ألفة] تم كتم: ${device}`);
    } else {
        const previous = ulfaMutedDevices.get(key);
        ulfaMutedDevices.delete(key);
        saveUlfaMutes();
        publishLocalMuteState(key, false, { device, previous });
        await sendUlfaModerationLog({ device, action: 'manual-unmute', reason: 'تم فك الكتم بواسطة مشرف', at: Date.now() }, true);
        await message.reply({ content: `✅ تم فك الكتم عن الجهاز: \`${device.replace(/[`@]/g, '')}\``, allowedMentions: { repliedUser: false } });
        console.log(`[ألفة] تم فك الكتم: ${device}`);
    }
});
