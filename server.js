const express = require("express");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const WebSocket = require("ws");

const app = express();
const PORT = 3000;

app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

const USER_DATA_DIR = process.env.USER_DATA_PATH || __dirname;
const CACHE_FILE = path.join(USER_DATA_DIR, "quests_cache.json");
let persistentQuestCache = {};

if (fs.existsSync(CACHE_FILE)) {
  try {
    persistentQuestCache = JSON.parse(fs.readFileSync(CACHE_FILE, "utf8"));
  } catch (e) {
    persistentQuestCache = {};
  }
}

function savePersistentCache() {
  try {
    fs.writeFileSync(CACHE_FILE, JSON.stringify(persistentQuestCache, null, 2));
  } catch (e) {
    console.error("Fout bij opslaan cache:", e.message);
  }
}

function getDiscordHeaders(token, region = "nl") {
  const langMap = { nl: "nl-NL", us: "en-US", uk: "en-GB", jp: "ja" };
  const locale = langMap[region] || "en-US";

  const superProps = {
    os: "Windows",
    browser: "Discord Client",
    release_channel: "stable",
    client_version: "1.0.9268",
    os_version: "10.0.26200",
    os_version_is_release: true,
    os_sdk_version: "26200",
    os_arch: "x64",
    app_arch: "x64",
    system_locale: "en-GB",
    has_client_mods: false,
    client_launch_id: crypto.randomUUID(),
    browser_user_agent:
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) discord/1.0.9268 Chrome/152.0.7977.169 Electron/44.10.2 Safari/537.36",
    browser_version: "44.10.2",
    os_build_revision: "9818",
    client_build_number: 673764,
    native_build_number: 98625,
    client_event_source: null,
    launch_signature: crypto.randomUUID(),
    client_heartbeat_session_id: crypto.randomUUID(),
    client_app_state: "focused",
  };

  return {
    Authorization: token.trim(),
    "Content-Type": "application/json",
    Accept: "*/*",
    "Accept-Language": "en-GB,nl-NL;q=0.9",
    Referer: "https://discord.com/quest-home",
    "User-Agent": superProps.browser_user_agent,
    "X-Debug-Options": "bugReporterEnabled",
    "X-Discord-Locale": locale,
    "X-Discord-Timezone": "Europe/Amsterdam",
    "X-Super-Properties": Buffer.from(JSON.stringify(superProps)).toString(
      "base64",
    ),
  };
}

async function discordFetch(url, options = {}, region = "nl") {
  const headers = { ...(options.headers || {}) };
  if (region === "us") {
    headers["X-Discord-Locale"] = "en-US";
    headers["Accept-Language"] = "en-US,en;q=0.9";
  }
  return fetch(url, { ...options, headers });
}

function parseDiscordQuest(q) {
  const config = q.config || {};
  const messages = config.messages || {};
  const taskConfig = config.task_config_v2 || config.task_config || {};
  const tasks = taskConfig.tasks || {};
  const taskKeys = Object.keys(tasks);

  // Filter ACHIEVEMENT_IN_ACTIVITY uit omdat deze server-side validatie vereist
  if (taskKeys.includes("ACHIEVEMENT_IN_ACTIVITY")) {
    return {
      skipped: true,
      reason: "ACHIEVEMENT_IN_ACTIVITY",
      title: messages.quest_name || q.id,
    };
  }

  const primaryTask = taskKeys[0] || "PLAY_ON_DESKTOP";
  const taskObj = tasks[primaryTask] || {};
  const secondsNeeded = taskObj.target || 900;

  const userStatus = q.user_status || {};
  const progressMap = userStatus.progress || {};
  const currentProgress = progressMap[primaryTask]?.value || 0;

  const rewards = config.rewards_config?.rewards || [];
  const primaryReward = rewards[0] || {};
  const rewardName =
    primaryReward.messages?.name || primaryReward.name || "Discord Beloning";
  const rewardType =
    primaryReward.type === 3
      ? "Discord Orbs"
      : primaryReward.type === 1
        ? "In-Game Item"
        : "Avatar Decoratie / Item";

  const isVideo =
    primaryTask === "WATCH_VIDEO" || primaryTask === "WATCH_VIDEO_ON_MOBILE";
  const completed =
    Boolean(userStatus.completed_at) || currentProgress >= secondsNeeded;
  const claimed = Boolean(userStatus.claimed_at);

  return {
    skipped: false,
    quest: {
      id: q.id,
      title:
        messages.quest_name || config.application?.name || "Onbekende Quest",
      gameTitle:
        messages.game_title || config.application?.name || "Discord Quest",
      applicationId: config.application?.id || null,
      taskName: primaryTask,
      isVideo,
      secondsNeeded,
      progressSeconds: Math.min(secondsNeeded, currentProgress),
      enrolled: Boolean(userStatus.enrolled_at),
      completed,
      claimed,
      reward: rewardName,
      rewardType,
      expiresAt: config.expires_at || null,
    },
  };
}

// 1. Quests ophalen
app.post("/api/quests", async (req, res) => {
  const { token, region } = req.body;
  if (!token)
    return res.status(400).json({ error: "Discord token ontbreekt." });

  const activeRegion = region || "nl";
  const logs = [];

  try {
    const headers = getDiscordHeaders(token, activeRegion);
    logs.push(`GET /api/v9/users/@me (Regio: ${activeRegion.toUpperCase()})`);

    const userRes = await discordFetch(
      "https://discord.com/api/v9/users/@me",
      { method: "GET", headers },
      activeRegion,
    );
    logs.push(`-> Status: ${userRes.status}`);

    if (userRes.status === 401 || userRes.status === 403) {
      return res
        .status(401)
        .json({ error: "Ongeldige Discord token (401/403).", logs });
    }

    const userData = await userRes.json();
    logs.push(`-> Ingelogd als: ${userData.username} (ID: ${userData.id})`);

    const regionsToCheck =
      activeRegion === "us" ? ["us"] : [activeRegion, "us"];
    const rawQuestsMap = new Map();

    for (const reg of regionsToCheck) {
      logs.push(`GET /api/v9/quests/@me (${reg.toUpperCase()})`);
      const qRes = await discordFetch(
        "https://discord.com/api/v9/quests/@me",
        { method: "GET", headers },
        reg,
      );
      logs.push(`-> Status: ${qRes.status}`);

      if (qRes.ok) {
        const qData = await qRes.json();
        const list = Array.isArray(qData.quests)
          ? qData.quests
          : Array.isArray(qData)
            ? qData
            : [];
        for (const item of list) {
          if (item && item.id) {
            rawQuestsMap.set(item.id, item);
          }
        }
      }
    }

    for (const [id, rawQuest] of rawQuestsMap.entries()) {
      const parsed = parseDiscordQuest(rawQuest);
      if (parsed.skipped) {
        logs.push(`-> Overgeslagen: "${parsed.title}" (${parsed.reason})`);
        delete persistentQuestCache[id];
        continue;
      }
      const existing = persistentQuestCache[id];
      if (existing && existing.claimed && !parsed.quest.claimed) {
        parsed.quest.claimed = true;
      }
      persistentQuestCache[id] = parsed.quest;
    }

    // Verwijder oude ACHIEVEMENT_IN_ACTIVITY of verlopen quests uit cache
    const now = Date.now();
    for (const cachedId of Object.keys(persistentQuestCache)) {
      const cq = persistentQuestCache[cachedId];
      if (cq.taskName === "ACHIEVEMENT_IN_ACTIVITY") {
        delete persistentQuestCache[cachedId];
      } else if (cq.expiresAt && new Date(cq.expiresAt).getTime() <= now) {
        delete persistentQuestCache[cachedId];
      }
    }

    savePersistentCache();

    const validQuests = Object.values(persistentQuestCache).filter(
      (q) => q.taskName !== "ACHIEVEMENT_IN_ACTIVITY",
    );

    logs.push(`-> Totaal bruikbare quests geladen: ${validQuests.length}`);
    res.json({
      quests: validQuests,
      logs,
      user: {
        id: userData.id,
        username: userData.username,
        globalName: userData.global_name || userData.username,
      },
    });
  } catch (error) {
    logs.push(`Fout: ${error.message}`);
    res.status(500).json({ error: error.message, logs });
  }
});

// 2. Inschrijven voor een quest
app.post("/api/enroll", async (req, res) => {
  const { token, questId, region } = req.body;
  if (!token || !questId)
    return res.status(400).json({ error: "Token en questId zijn verplicht." });

  const activeRegion = region || "nl";
  try {
    const headers = getDiscordHeaders(token, activeRegion);
    const response = await discordFetch(
      `https://discord.com/api/v9/quests/${questId}/enroll`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          location: 11,
          is_targeted: false,
          metadata_raw: null,
        }),
      },
      activeRegion,
    );

    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const removed = response.status === 404;
      if (removed && persistentQuestCache[questId]) {
        delete persistentQuestCache[questId];
        savePersistentCache();
      }
      return res.status(response.status).json({
        error: data.message || `Inschrijven mislukt (HTTP ${response.status})`,
        removed,
      });
    }

    if (persistentQuestCache[questId]) {
      persistentQuestCache[questId].enrolled = true;
      savePersistentCache();
    }

    res.json({ success: true, data });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 3. Voortgang spoofen (Video / Heartbeat / Desktop Gateway)
app.post("/api/spoof", async (req, res) => {
  const {
    token,
    questId,
    taskName,
    applicationId,
    isVideo,
    region,
    progress,
    secondsNeeded,
    terminal,
  } = req.body;
  if (!token || !questId)
    return res.status(400).json({ error: "Token en questId zijn verplicht." });

  const activeRegion = region || "nl";
  const headers = getDiscordHeaders(token, activeRegion);

  try {
    // A. Video quests
    if (
      isVideo ||
      taskName === "WATCH_VIDEO" ||
      taskName === "WATCH_VIDEO_ON_MOBILE"
    ) {
      const response = await discordFetch(
        `https://discord.com/api/v9/quests/${questId}/video-progress`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({
            timestamp: Math.min(secondsNeeded, Math.floor(progress)),
          }),
        },
        activeRegion,
      );

      if (response.status === 429) {
        return res.status(429).json({ error: "Rate limit bereikt (429)" });
      }

      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        return res
          .status(response.status)
          .json({
            error: data.message || `Video progress fout (${response.status})`,
          });
      }

      const serverProg = data.progress?.[taskName]?.value ?? progress;
      const completed =
        Boolean(data.completed_at) ||
        Boolean(terminal) ||
        serverProg >= secondsNeeded;

      if (persistentQuestCache[questId]) {
        persistentQuestCache[questId].progressSeconds = Math.min(
          secondsNeeded,
          serverProg,
        );
        persistentQuestCache[questId].completed = completed;
        savePersistentCache();
      }

      return res.json({ success: true, serverProgress: serverProg, completed });
    }

    // B. Desktop Game quests via tijdelijke Gateway Presence (Opcode 3)
    if (taskName === "PLAY_ON_DESKTOP" && applicationId) {
      await triggerDesktopPresencePulse(token, applicationId);
    }

    // C. Standaard Heartbeat voor Activity / Stream / Desktop quests
    const response = await discordFetch(
      `https://discord.com/api/v9/quests/${questId}/heartbeat`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          stream_key: `call:${questId}:1`,
          terminal: Boolean(terminal),
        }),
      },
      activeRegion,
    );

    if (response.status === 429) {
      return res.status(429).json({ error: "Rate limit bereikt (429)" });
    }

    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      return res
        .status(response.status)
        .json({ error: data.message || `Heartbeat fout (${response.status})` });
    }

    const serverProg = data.progress?.[taskName]?.value ?? progress;
    const completed =
      Boolean(data.completed_at) ||
      Boolean(terminal) ||
      serverProg >= secondsNeeded;

    if (persistentQuestCache[questId]) {
      persistentQuestCache[questId].progressSeconds = Math.min(
        secondsNeeded,
        serverProg,
      );
      persistentQuestCache[questId].completed = completed;
      savePersistentCache();
    }

    res.json({ success: true, serverProgress: serverProg, completed });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

function triggerDesktopPresencePulse(token, applicationId) {
  return new Promise((resolve) => {
    const ws = new WebSocket("wss://gateway.discord.gg/?v=9&encoding=json");
    const timeout = setTimeout(() => {
      try {
        ws.close();
      } catch (_) {}
      resolve();
    }, 4500);

    ws.on("message", (raw) => {
      try {
        const payload = JSON.parse(raw);
        if (payload.op === 10) {
          ws.send(
            JSON.stringify({
              op: 2,
              d: {
                token: token.trim(),
                capabilities: 16381,
                properties: {
                  os: "Windows",
                  browser: "Discord Client",
                  device: "",
                },
                presence: {
                  status: "online",
                  since: 0,
                  activities: [
                    {
                      name: "Discord Quest",
                      type: 0,
                      application_id: String(applicationId),
                      timestamps: { start: Date.now() },
                    },
                  ],
                  afk: false,
                },
              },
            }),
          );

          setTimeout(() => {
            clearTimeout(timeout);
            try {
              ws.close();
            } catch (_) {}
            resolve();
          }, 1500);
        }
      } catch (_) {}
    });

    ws.on("error", () => {
      clearTimeout(timeout);
      resolve();
    });
  });
}

// 4. Beloning claimen (/claim-reward)
app.post("/api/claim", async (req, res) => {
  const { token, questId, region, captchaKey, captchaRqtoken } = req.body;
  if (!token || !questId)
    return res.status(400).json({ error: "Token en questId zijn verplicht." });

  const activeRegion = region || "nl";
  try {
    const headers = getDiscordHeaders(token, activeRegion);
    if (captchaKey) headers["X-Captcha-Key"] = captchaKey;
    if (captchaRqtoken) headers["X-Captcha-Rqtoken"] = captchaRqtoken;

    const response = await discordFetch(
      `https://discord.com/api/v9/quests/${questId}/claim-reward`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          platform: 0,
          location: 11,
        }),
      },
      activeRegion,
    );

    const data = await response.json().catch(() => ({}));

    if (!response.ok) {
      const hasCaptcha = Boolean(data.captcha_sitekey || data.captcha_key);
      return res.status(response.status).json({
        error: hasCaptcha
          ? "Discord vereist CAPTCHA-verificatie om de beloning te claimen."
          : data.message || `HTTP ${response.status}`,
        captchaRequired: hasCaptcha,
        captchaSitekey: data.captcha_sitekey || null,
        captchaRqdata: data.captcha_rqdata || null,
        captchaRqtoken: data.captcha_rqtoken || null,
      });
    }

    if (persistentQuestCache[questId]) {
      persistentQuestCache[questId].claimed = true;
      persistentQuestCache[questId].completed = true;
      savePersistentCache();
    }

    res.json({ success: true, data });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.listen(PORT, () => {
  console.log(
    `Discord Quest Automation Server draait op http://localhost:${PORT}`,
  );
});
