const wppconnect = require('@wppconnect-team/wppconnect');
const path = require('path');
const fs = require('fs');

const SESSIONS_DIR = path.join(__dirname, 'sessions');
const MEDIA_DIR = path.join(__dirname, 'media');

// Ensure directories exist
if (!fs.existsSync(SESSIONS_DIR)) fs.mkdirSync(SESSIONS_DIR, { recursive: true });
if (!fs.existsSync(MEDIA_DIR)) fs.mkdirSync(MEDIA_DIR, { recursive: true });

// Active sessions: instanceId → WPPConnect client
const sessions = new Map();

// LID → real phone mapping (built during loadExistingChats)
// Key: LID number (e.g. "259287695781895"), Value: real phone (e.g. "554498049259")
const lidToPhone = new Map();

// Prevent concurrent loadExistingChats for the same instance
const loadingChats = new Set();

// Callbacks set by server.js
let callbacks = {
  onQr: () => {},
  onConnected: () => {},
  onDisconnected: () => {},
  onMessage: () => {},
};

function setCallbacks(cbs) {
  callbacks = { ...callbacks, ...cbs };
}

/**
 * Download media from a WPP message and save to /media
 */
async function downloadMedia(client, msg) {
  try {
    if (!msg.isMedia && !msg.isMMS) return null;
    const buffer = await client.decryptFile(msg);
    if (!buffer) return null;

    const ext = msg.mimetype ? msg.mimetype.split('/')[1].split(';')[0] : 'bin';
    const filename = `${msg.id || Date.now()}.${ext}`;
    const filepath = path.join(MEDIA_DIR, filename);
    fs.writeFileSync(filepath, buffer);
    console.log(`[WPP] Media saved: ${filename}`);
    return filename;
  } catch (e) {
    console.warn(`[WPP] Failed to download media: ${e.message}`);
    return null;
  }
}

/**
 * Get profile picture URL for a contact
 */
async function getProfilePic(client, contactId) {
  // Method 1: Try classic method first
  try {
    const pic = await client.getProfilePicFromServer(contactId);
    if (pic?.eurl || pic?.imgFull) return pic.eurl || pic.imgFull;
  } catch { /* LID issue likely, try internal API */ }

  // Method 2: Use internal WPP API with WID resolution
  try {
    const result = await client.page.evaluate(async (cid) => {
      try {
        let targetId = cid;
        try {
          const exists = await WPP.contact.queryExists(cid);
          if (exists && exists.wid) {
            targetId = exists.wid._serialized || exists.wid.toString();
          }
        } catch (e) { /* use original */ }

        const pic = await WPP.contact.getProfilePictureUrl(targetId, true);
        return pic || null;
      } catch (e) {
        try {
          const pic = await WPP.contact.getProfilePictureUrl(cid, false);
          return pic || null;
        } catch { return null; }
      }
    }, contactId);
    return result;
  } catch {
    return null;
  }
}

/**
 * Get detailed contact info (name, about, phone, pic)
 */
async function getContactInfo(client, contactId) {
  try {
    const result = await client.page.evaluate(async (cid) => {
      try {
        let targetId = cid;
        try {
          const exists = await WPP.contact.queryExists(cid);
          if (exists && exists.wid) {
            targetId = exists.wid._serialized || exists.wid.toString();
          }
        } catch { /* use original */ }

        const info = {};

        try {
          info.profilePic = await WPP.contact.getProfilePictureUrl(targetId, true) || null;
        } catch { info.profilePic = null; }

        try {
          const about = await WPP.contact.getAbout(targetId);
          info.about = about?.status || about || null;
        } catch { info.about = null; }

        try {
          const contact = await WPP.contact.get(targetId);
          info.pushname = contact?.pushname || null;
          info.name = contact?.name || contact?.formattedName || contact?.pushname || null;
          info.shortName = contact?.shortName || null;
          info.isBusiness = contact?.isBusiness || false;
          info.isEnterprise = contact?.isEnterprise || false;
        } catch { /* ok */ }

        return info;
      } catch (e) {
        return { error: e.message };
      }
    }, contactId);
    return result;
  } catch {
    return {};
  }
}

/**
 * Check if a saved session (tokens) exists for this instance
 */
function hasStoredSession(instanceId) {
  const tokenPath = path.join(SESSIONS_DIR, `${instanceId}.data.json`);
  return fs.existsSync(tokenPath);
}

/**
 * Start a WPPConnect session for an instance
 */
async function startSession(instanceId, instanceName) {
  console.log(`[WPP] Starting session for ${instanceId} (${instanceName})...`);

  if (sessions.has(instanceId)) {
    console.log(`[WPP] Session ${instanceId} already active, reusing`);
    return sessions.get(instanceId);
  }

  const client = await wppconnect.create({
    session: instanceId,
    folderNameToken: SESSIONS_DIR,
    headless: true,
    useChrome: false,
    puppeteerOptions: {
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-accelerated-2d-canvas',
        '--no-first-run',
        '--disable-gpu',
      ],
    },
    autoClose: 0,
    tokenStore: 'file',
    catchQR: (base64Qr, asciiQR, attempts, urlCode) => {
      console.log(`[WPP] QR Code for ${instanceId} (attempt ${attempts})`);
      callbacks.onQr(instanceId, base64Qr);
    },
    statusFind: (statusSession, session) => {
      console.log(`[WPP] Status ${instanceId}: ${statusSession}`);
      if (statusSession === 'inChat' || statusSession === 'isLogged') {
        // Connected
      }
      if (statusSession === 'desconnectedMobile' || statusSession === 'deleteToken') {
        callbacks.onDisconnected(instanceId);
      }
    },
    logQR: false,
  });

  sessions.set(instanceId, client);

  // Use useHere to take over the session if open elsewhere
  try {
    await client.useHere();
  } catch (e) {
    console.warn(`[WPP] useHere failed for ${instanceId}: ${e.message}`);
  }

  // Get phone number
  let phone = '';
  try {
    const hostDevice = await client.getHostDevice();
    phone = hostDevice?.wid?.user || hostDevice?.wid?._serialized?.split('@')[0] || '';
  } catch (e) {
    try {
      const wid = await client.getWid();
      phone = wid?.split('@')[0] || '';
    } catch { /* ok */ }
  }

  callbacks.onConnected(instanceId, phone);

  // Listen for incoming messages
  client.onMessage(async (msg) => {
    try {
      let mediaFile = null;
      if (msg.isMedia || msg.isMMS) {
        mediaFile = await downloadMedia(client, msg);
      }

      // If media but download failed, don't pass raw base64 as body
      let body = msg.body || '';
      if ((msg.isMedia || msg.isMMS) && !mediaFile) {
        body = '[Mídia não disponível]';
      } else if ((msg.isMedia || msg.isMMS) && mediaFile) {
        body = ''; // body not needed when we have the file
      }

      callbacks.onMessage(instanceId, {
        from: msg.from,
        body,
        name: msg.sender?.pushname || msg.sender?.formattedName || msg.notifyName || '',
        isMedia: msg.isMedia || msg.isMMS || false,
        mediaFile,
        type: msg.type,
        isHistory: false,
      });
    } catch (e) {
      console.error(`[WPP] onMessage error:`, e.message);
    }
  });

  // Handle disconnect events
  client.onStateChange((state) => {
    console.log(`[WPP] State change ${instanceId}: ${state}`);
    const disconnectStates = ['CONFLICT', 'UNPAIRED', 'UNLAUNCHED'];
    if (disconnectStates.includes(state)) {
      // Try to reconnect with useHere
      client.useHere().catch(() => {});
    }
  });

  // Load existing chats in background
  setTimeout(() => {
    loadExistingChats(instanceId, client).catch(e =>
      console.warn(`[WPP] loadExistingChats error: ${e.message}`)
    );
  }, 5000);

  console.log(`[WPP] Session ${instanceId} fully initialized`);
  return client;
}

/**
 * Load existing chats/conversations from WhatsApp
 */
async function loadExistingChats(instanceId, client) {
  if (loadingChats.has(instanceId)) {
    console.log(`[WPP] loadExistingChats already in progress for ${instanceId}`);
    return;
  }
  loadingChats.add(instanceId);

  try {
    console.log(`[WPP] Loading existing chats for ${instanceId}...`);
    const chats = await client.listChats();
    if (!chats || !chats.length) {
      console.log(`[WPP] No chats found for ${instanceId}`);
      return;
    }

    console.log(`[WPP] Found ${chats.length} chats for ${instanceId}`);

    for (const chat of chats.slice(0, 50)) {
      try {
        if (chat.isGroup) continue;
        const chatIdSerialized = chat.id?._serialized || String(chat.id || '');
        let phoneClean = chat.id?.user || chatIdSerialized.split('@')[0] || '';
        if (!phoneClean) continue;

        // Detect if this is a LID (WhatsApp internal Linked ID) or non-numeric ID
        // Real phone numbers are typically 10-13 digits. LIDs are 14+ digits.
        const isLikelyLID = /^\d+$/.test(phoneClean) && phoneClean.length > 13;
        const isNonNumeric = !/^\d+$/.test(phoneClean);
        const needsResolve = isLikelyLID || isNonNumeric;

        if (needsResolve) {
          console.log(`[WPP] ${isLikelyLID ? 'LID' : 'Non-numeric'} detected: "${phoneClean}", resolving real number...`);
          try {
            const resolved = await client.page.evaluate(async (cid) => {
              try {
                // Method 1: queryExists — most reliable for LID resolution
                try {
                  const exists = await WPP.contact.queryExists(cid);
                  if (exists?.wid?.user && /^\d{10,13}$/.test(exists.wid.user)) {
                    return exists.wid.user;
                  }
                } catch { /* try next */ }

                // Method 2: Get contact object
                try {
                  const contact = await WPP.contact.get(cid);
                  if (contact) {
                    if (contact.id?.user && /^\d{10,13}$/.test(contact.id.user)) return contact.id.user;
                    const ser = contact.id?._serialized || '';
                    const serPhone = ser.split('@')[0];
                    if (/^\d{10,13}$/.test(serPhone)) return serPhone;
                    if (contact.phoneNumber) {
                      const pn = String(contact.phoneNumber).replace(/\D/g, '');
                      if (/^\d{10,13}$/.test(pn)) return pn;
                    }
                  }
                } catch { /* try next */ }

                // Method 3: Look in Store.Contact
                try {
                  if (window.Store && window.Store.Contact) {
                    const storeContact = window.Store.Contact.get(cid);
                    if (storeContact) {
                      const phoneNum = storeContact.id?.user;
                      if (phoneNum && /^\d{10,13}$/.test(phoneNum)) return phoneNum;
                    }
                  }
                } catch { /* skip */ }

                return null;
              } catch { return null; }
            }, chatIdSerialized);
            if (resolved) {
              console.log(`[WPP] Resolved "${phoneClean}" → "${resolved}"`);
              lidToPhone.set(phoneClean, resolved);
              lidToPhone.set(chatIdSerialized, resolved);
              phoneClean = resolved;
            } else {
              console.log(`[WPP] Could not resolve "${phoneClean}", skipping`);
              continue;
            }
          } catch (e) {
            console.warn(`[WPP] Resolve error: ${e.message}`);
            continue;
          }
        }

        const chatName = chat.contact?.pushname || chat.contact?.formattedName || chat.name || phoneClean;
        // Always use the clean phone number with @c.us as the "from" for consistent DB storage
        const fromId = phoneClean + '@c.us';

        // Load messages using multiple methods
        // Use the resolved phone @c.us if we resolved a LID, otherwise use original chatIdSerialized
        const resolvedChatId = phoneClean + '@c.us';
        let messages = [];

        // Method 1: Try with resolved phone @c.us
        try {
          messages = await client.loadEarlierMessages(resolvedChatId, 100) || [];
          console.log(`[WPP] loadEarlierMessages(${resolvedChatId}) → ${messages.length} msgs`);
        } catch (e) {
          console.warn(`[WPP] loadEarlierMessages(${resolvedChatId}) failed: ${e.message}`);
        }

        // Method 2: If no messages, try with original LID chatId
        if (messages.length === 0 && chatIdSerialized !== resolvedChatId) {
          try {
            messages = await client.loadEarlierMessages(chatIdSerialized, 100) || [];
            console.log(`[WPP] loadEarlierMessages(${chatIdSerialized}) → ${messages.length} msgs`);
          } catch (e) {
            console.warn(`[WPP] loadEarlierMessages(${chatIdSerialized}) failed: ${e.message}`);
          }
        }

        // Method 3: If still no messages, try via WPP.chat.getMessages in browser
        if (messages.length === 0) {
          try {
            messages = await client.page.evaluate(async (cid, phoneCus) => {
              const ids = [phoneCus, cid];
              for (const id of ids) {
                try {
                  const msgs = await WPP.chat.getMessages(id, { count: 100 });
                  if (msgs && msgs.length > 0) {
                    return msgs.map(m => ({
                      body: m.body || '',
                      fromMe: m.fromMe || false,
                      t: m.t || 0,
                      type: m.type || 'chat',
                      isMedia: m.isMedia || false,
                      isMMS: m.isMMS || false,
                    }));
                  }
                } catch {}
              }
              return [];
            }, chatIdSerialized, resolvedChatId) || [];
            console.log(`[WPP] WPP.chat.getMessages → ${messages.length} msgs for ${phoneClean}`);
          } catch (e) {
            console.warn(`[WPP] WPP.chat.getMessages failed for ${phoneClean}: ${e.message}`);
          }
        }

        if (messages && messages.length > 0) {
          const historyMessages = [];
          for (const m of messages) {
            let mediaFile = null;
            if (m.isMedia || m.isMMS) {
              try {
                mediaFile = await downloadMedia(client, m);
              } catch { /* skip */ }
            }

            // Don't store raw base64 as body for media messages
            let msgBody = m.body || '';
            if ((m.isMedia || m.isMMS) && !mediaFile) {
              msgBody = '[Mídia não disponível]';
            } else if ((m.isMedia || m.isMMS) && mediaFile) {
              msgBody = '';
            }

            historyMessages.push({
              body: msgBody,
              fromMe: m.fromMe || false,
              t: m.t || Math.floor(Date.now() / 1000),
              mediaFile,
              type: m.type,
            });
          }

          callbacks.onMessage(instanceId, {
            from: fromId,
            body: messages[messages.length - 1]?.body || '',
            name: chatName,
            isHistory: true,
            historyMessages,
            chatTimestamp: chat.t || 0,
          });
        } else {
          callbacks.onMessage(instanceId, {
            from: fromId,
            body: chat.lastMessage?.body || '',
            name: chatName,
            isHistory: true,
            historyMessages: [],
            chatTimestamp: chat.t || 0,
          });
        }
      } catch (e) {
        console.warn(`[WPP] Error loading chat: ${e.message}`);
      }
    }

    console.log(`[WPP] Finished loading chats for ${instanceId}`);
  } catch (e) {
    console.error(`[WPP] loadExistingChats error: ${e.message}`);
  } finally {
    loadingChats.delete(instanceId);
  }
}

/**
 * Send a text message via WhatsApp (3 methods with fallback)
 */
async function sendMessage(instanceId, toPhone, message) {
  const client = sessions.get(instanceId);
  if (!client) {
    console.error(`[WPP] No session for ${instanceId}`);
    return false;
  }

  console.log(`[WPP] ── sendMessage ──────────────────────────────────────`);
  console.log(`[WPP]   instanceId: ${instanceId}`);
  console.log(`[WPP]   toPhone: ${toPhone}`);
  console.log(`[WPP]   message: ${message.substring(0, 80)}${message.length > 80 ? '...' : ''}`);

  const phoneClean = toPhone.replace(/\D/g, '');
  const chatId = phoneClean + '@c.us';
  console.log(`[WPP]   chatId: ${chatId}`);

  // ═══ METHOD 1: Resolve contact first, then send via internal WPP API ═══
  try {
    console.log(`[WPP]   Method 1: queryExists → resolve WID → sendTextMessage...`);
    const result = await client.page.evaluate(async (cid, phone, msg) => {
      try {
        let targetId = cid;
        try {
          const exists = await WPP.contact.queryExists(cid);
          if (exists && exists.wid) {
            targetId = exists.wid._serialized || exists.wid.toString();
          }
        } catch (qe) {
          try {
            const exists2 = await WPP.contact.queryExists(phone);
            if (exists2 && exists2.wid) {
              targetId = exists2.wid._serialized || exists2.wid.toString();
            }
          } catch (qe2) { /* continue with original cid */ }
        }

        try { await WPP.chat.find(targetId); } catch (fe) { /* ok */ }

        const r = await WPP.chat.sendTextMessage(targetId, msg);
        return { ok: true, targetId, id: r && r.id ? JSON.stringify(r.id).substring(0, 80) : 'sent' };
      } catch (e) {
        return { ok: false, err: e.message || String(e) };
      }
    }, chatId, phoneClean, message);
    console.log(`[WPP]   Method 1 result:`, JSON.stringify(result));
    if (result && result.ok) {
      console.log(`[WPP] ✅ Message sent! (resolved to: ${result.targetId})`);
      return true;
    }
    console.error(`[WPP] ❌ Method 1 failed: ${result ? result.err : 'unknown'}`);
  } catch (err1) {
    console.error(`[WPP] ❌ Method 1 exception: ${err1.message}`);
  }

  // ═══ METHOD 2: Find chat in Store by phone number ═══
  try {
    console.log(`[WPP]   Method 2: Store.Chat lookup by phone...`);
    const result = await client.page.evaluate(async (phone, msg) => {
      try {
        const chatModels = window.Store && window.Store.Chat
          ? window.Store.Chat.getModelsArray()
          : [];
        const matchingChat = chatModels.find(c => {
          const sid = c.id && c.id._serialized ? c.id._serialized : String(c.id || '');
          return sid.includes(phone);
        });
        if (matchingChat) {
          const realId = matchingChat.id._serialized || matchingChat.id.toString();
          const r = await WPP.chat.sendTextMessage(realId, msg);
          return { ok: true, method: 'Store.Chat lookup', realId };
        }
        const matchingIds = chatModels
          .filter(c => { const sid = c.id?._serialized || String(c.id || ''); return sid.includes(phone); })
          .map(c => c.id?._serialized || String(c.id)).slice(0, 5);
        return { ok: false, err: 'No matching chat in Store', matchingIds, totalChats: chatModels.length };
      } catch (e) {
        return { ok: false, err: e.message || String(e) };
      }
    }, phoneClean, message);
    console.log(`[WPP]   Method 2 result:`, JSON.stringify(result).substring(0, 400));
    if (result && result.ok) {
      console.log(`[WPP] ✅ Method 2 succeeded! realId: ${result.realId}`);
      return true;
    }
    console.error(`[WPP] ❌ Method 2 failed: ${result ? result.err : 'unknown'}`);
  } catch (err2) {
    console.error(`[WPP] ❌ Method 2 exception: ${err2.message}`);
  }

  // ═══ METHOD 3: Scan WPP.chat.list for phone match ═══
  try {
    console.log(`[WPP]   Method 3: WPP.chat.list scan...`);
    const result = await client.page.evaluate(async (phone, msg) => {
      try {
        const allChats = await WPP.chat.list();
        const matching = allChats.filter(c => {
          const sid = c.id && c.id._serialized ? c.id._serialized : String(c.id || '');
          return sid.includes(phone);
        });
        if (matching.length > 0) {
          const targetId = matching[0].id._serialized || matching[0].id.toString();
          const r = await WPP.chat.sendTextMessage(targetId, msg);
          return { ok: true, targetId };
        }
        const sampleIds = allChats.slice(0, 10).map(c => c.id?._serialized || String(c.id));
        return { ok: false, err: `Phone ${phone} not found in ${allChats.length} chats`, sampleIds };
      } catch (e) {
        return { ok: false, err: e.message || String(e) };
      }
    }, phoneClean, message);
    console.log(`[WPP]   Method 3 result:`, JSON.stringify(result).substring(0, 500));
    if (result && result.ok) {
      console.log(`[WPP] ✅ Method 3 succeeded! targetId: ${result.targetId}`);
      return true;
    }
    console.error(`[WPP] ❌ Method 3 failed: ${result ? result.err : 'unknown'}`);
  } catch (err3) {
    console.error(`[WPP] ❌ Method 3 exception: ${err3.message}`);
  }

  console.error(`[WPP] ❌ ALL METHODS FAILED for phone ${phoneClean}. Message NOT sent.`);
  return false;
}

/**
 * Get debug info for an instance session
 */
async function getSessionDebug(instanceId) {
  const client = sessions.get(instanceId);
  if (!client) return { active: false, reason: 'no session in map' };

  try {
    const info = {};
    info.active = true;
    info.hasPage = !!client.page;

    try {
      const state = await client.getConnectionState();
      info.connectionState = state;
    } catch { info.connectionState = 'unknown'; }

    try {
      const battery = await client.getBatteryLevel();
      info.battery = battery;
    } catch { info.battery = 'unknown'; }

    return info;
  } catch (e) {
    return { active: true, error: e.message };
  }
}

/**
 * Disconnect a WhatsApp session
 */
async function disconnectSession(instanceId, keepSession = true) {
  const client = sessions.get(instanceId);
  if (!client) {
    console.log(`[WPP] No active session to disconnect for ${instanceId}`);
    return;
  }

  try {
    if (keepSession) {
      await client.close();
    } else {
      await client.logout();
      await client.close();
    }
    console.log(`[WPP] Session ${instanceId} disconnected (keepSession=${keepSession})`);
  } catch (e) {
    console.warn(`[WPP] Disconnect error for ${instanceId}: ${e.message}`);
  }

  sessions.delete(instanceId);

  // Remove saved tokens if not keeping session
  if (!keepSession) {
    try {
      const tokenPath = path.join(SESSIONS_DIR, `${instanceId}.data.json`);
      if (fs.existsSync(tokenPath)) {
        fs.unlinkSync(tokenPath);
        console.log(`[WPP] Removed saved tokens for ${instanceId}`);
      }
    } catch (e) { /* ignore */ }
  }
}

function getSession(instanceId) {
  return sessions.get(instanceId) || null;
}

module.exports = { startSession, sendMessage, disconnectSession, getSession, setCallbacks, loadChats: loadExistingChats, getProfilePic, downloadMedia, MEDIA_DIR, getSessionDebug, getContactInfo, lidToPhone };