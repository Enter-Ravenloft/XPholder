const { Pool } = require("pg");
const { playerName } = require("../xpholder/utils/playerName");

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.NODE_ENV === "production" ? { rejectUnauthorized: false } : false,
});

function validateGuildId(guildId) {
  if (!/^\d+$/.test(guildId)) {
    throw new Error(`Invalid guildId: ${guildId}`);
  }
}

async function getRegisteredGuilds() {
  const res = await pool.query(
    `SELECT schema_name FROM information_schema.schemata WHERE schema_name LIKE 'guild%';`
  );
  return res.rows.map((r) => r.schema_name.replace("guild", ""));
}

function buildDateFilter(paramIndex, { from, to } = {}, alias = "") {
  const prefix = alias ? `${alias}.` : "";
  const conditions = [];
  const params = [];
  if (from) {
    conditions.push(`${prefix}start_date >= $${paramIndex}`);
    params.push(from);
    paramIndex++;
  }
  if (to) {
    conditions.push(`${prefix}start_date <= $${paramIndex}`);
    params.push(to);
    paramIndex++;
  }
  return { conditions, params, nextIndex: paramIndex };
}

async function getEventStats(guildId, dateRange = {}) {
  validateGuildId(guildId);
  const schema = `guild${guildId}`;
  const { conditions, params } = buildDateFilter(1, dateRange);
  const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

  const { conditions: joinConditions } = buildDateFilter(1, dateRange, "e");
  const eventJoinWhere = joinConditions.length > 0 ? `WHERE ${joinConditions.join(" AND ")}` : "";

  const eventsRes = await pool.query(
    `SELECT
      COUNT(*) as total_events,
      COUNT(*) FILTER (WHERE status = 'active') as active_events,
      COUNT(*) FILTER (WHERE status = 'completed') as completed_events
     FROM ${schema}.events ${where};`,
    params
  );

  const participantRes = await pool.query(
    `SELECT
      COUNT(DISTINCT ep.character_id) as total_participants,
      COALESCE(
        (SELECT AVG(cnt) FROM (
          SELECT COUNT(*) as cnt FROM ${schema}.event_participants ep2
          JOIN ${schema}.events e ON ep2.event_id = e.event_id
          ${eventJoinWhere}
          GROUP BY ep2.event_id
        ) sub),
        0
      ) as avg_party_size
     FROM ${schema}.event_participants ep
     JOIN ${schema}.events e ON ep.event_id = e.event_id
     ${eventJoinWhere};`,
    params
  );

  const hasPlayers = await hasPlayersTable(guildId);
  const topDmJoin = hasPlayers
    ? `LEFT JOIN ${schema}.players p ON ed.user_id = p.player_id`
    : "";
  const topDmNameCol = hasPlayers
    ? `COALESCE(p.display_name, ed.username) as username`
    : `ed.username`;
  const dmRes = await pool.query(
    `SELECT ed.user_id, ${topDmNameCol}, COUNT(*) as event_count,
      COUNT(*) FILTER (WHERE ed.is_primary) as primary_count
     FROM ${schema}.event_dms ed
     JOIN ${schema}.events e ON ed.event_id = e.event_id
     ${topDmJoin}
     ${eventJoinWhere}
     GROUP BY ed.user_id, ${hasPlayers ? "COALESCE(p.display_name, ed.username)" : "ed.username"}
     ORDER BY event_count DESC
     LIMIT 10;`,
    params
  );

  const tierRes = await pool.query(
    `SELECT tier, COUNT(*) as count
     FROM ${schema}.events ${where}
     GROUP BY tier
     ORDER BY CASE WHEN tier ~ '^\\d' THEN CAST(split_part(tier, '-', 1) AS INTEGER) ELSE 999 END;`,
    params
  );

  const typeRes = await pool.query(
    `SELECT event_type, COUNT(*) as count
     FROM ${schema}.events ${where}
     GROUP BY event_type
     ORDER BY count DESC;`,
    params
  );

  return {
    ...eventsRes.rows[0],
    ...participantRes.rows[0],
    top_dms: dmRes.rows,
    events_by_tier: tierRes.rows,
    events_by_type: typeRes.rows,
  };
}

async function getEvents(guildId, status = null, { limit = null, offset = 0, sortDir = "desc" } = {}) {
  validateGuildId(guildId);
  const schema = `guild${guildId}`;
  const dir = sortDir === "asc" ? "ASC" : "DESC";

  let whereClause = "";
  const params = [];
  let paramIdx = 1;

  if (status) {
    whereClause = `WHERE e.status = $${paramIdx}`;
    params.push(status);
    paramIdx++;
  }

  // Get total count
  const countRes = await pool.query(
    `SELECT COUNT(*) as total FROM ${schema}.events e ${whereClause};`,
    params
  );
  const totalCount = parseInt(countRes.rows[0].total);

  // Get paginated results
  let query = `
    SELECT e.*,
      (SELECT COUNT(*) FROM ${schema}.event_participants
        WHERE event_id = e.event_id
          AND (removal_reason IS NULL OR removal_reason = 'death')) as participant_count,
      (SELECT string_agg(username, ', ') FROM ${schema}.event_dms WHERE event_id = e.event_id) as dm_names
    FROM ${schema}.events e
    ${whereClause}
    ORDER BY e.start_date ${dir}`;

  const dataParams = [...params];
  if (limit) {
    query += ` LIMIT $${paramIdx}`;
    dataParams.push(limit);
    paramIdx++;
    query += ` OFFSET $${paramIdx}`;
    dataParams.push(offset);
  }
  query += ";";

  const res = await pool.query(query, dataParams);
  return { events: res.rows, totalCount };
}

async function getEvent(guildId, eventId) {
  validateGuildId(guildId);
  const schema = `guild${guildId}`;
  const eventRes = await pool.query(
    `SELECT * FROM ${schema}.events WHERE event_id = $1;`,
    [eventId]
  );
  if (eventRes.rows.length === 0) return null;

  const participantRes = await pool.query(
    `SELECT ep.*,
       COALESCE(ep.character_name, c.name) as character_name,
       COALESCE(ep.player_id, c.player_id) as player_id,
       c.xp as current_xp,
       p.username,
       p.display_name,
       p.is_member,
       p.inactive_days
     FROM ${schema}.event_participants ep
     LEFT JOIN ${schema}.characters c ON ep.character_id = c.character_id
     LEFT JOIN ${schema}.players p ON COALESCE(ep.player_id, c.player_id) = p.player_id
     WHERE ep.event_id = $1
       AND (ep.removal_reason IS NULL OR ep.removal_reason = 'death')
     ORDER BY ep.joined_at;`,
    [eventId]
  );

  const dmRes = await pool.query(
    `SELECT * FROM ${schema}.event_dms WHERE event_id = $1 ORDER BY is_primary DESC;`,
    [eventId]
  );

  return {
    ...eventRes.rows[0],
    participants: participantRes.rows,
    dms: dmRes.rows,
  };
}

async function getDroppedParticipants(guildId, eventId) {
  validateGuildId(guildId);
  const schema = `guild${guildId}`;
  const res = await pool.query(
    `SELECT ep.*,
       COALESCE(ep.character_name, c.name) as character_name,
       COALESCE(ep.player_id, c.player_id) as player_id,
       c.xp as current_xp,
       p.username,
       p.display_name,
       p.is_member,
       p.inactive_days
     FROM ${schema}.event_participants ep
     LEFT JOIN ${schema}.characters c ON ep.character_id = c.character_id
     LEFT JOIN ${schema}.players p ON COALESCE(ep.player_id, c.player_id) = p.player_id
     WHERE ep.event_id = $1 AND ep.removal_reason = 'dropped'
     ORDER BY ep.joined_at;`,
    [eventId]
  );
  return res.rows;
}

async function getGuildConfig(guildId, key) {
  validateGuildId(guildId);
  const schema = `guild${guildId}`;
  const res = await pool.query(
    `SELECT value FROM ${schema}.config WHERE name = $1;`,
    [key]
  );
  return res.rows.length > 0 ? res.rows[0].value : null;
}

async function hasEventsTable(guildId) {
  validateGuildId(guildId);
  const schema = `guild${guildId}`;
  const res = await pool.query(
    `SELECT EXISTS (
      SELECT FROM information_schema.tables
      WHERE table_schema = $1 AND table_name = 'events'
    );`,
    [schema]
  );
  return res.rows[0].exists;
}

async function loadLevelThresholds(schema) {
  const res = await pool.query(
    `SELECT level, xp_to_next FROM ${schema}.levels ORDER BY level;`
  );
  const thresholds = [0];
  let cumulative = 0;
  for (const row of res.rows) {
    cumulative += row.xp_to_next;
    thresholds.push(cumulative);
  }
  return thresholds;
}

function levelFromXp(xp, thresholds) {
  for (let i = thresholds.length - 1; i >= 0; i--) {
    if (xp >= thresholds[i]) return Math.min(i + 1, 20);
  }
  return 1;
}

function bucketCharactersByLevel(charsWithXp, brackets, thresholds, keyField = "character_id") {
  const byBracket = {};
  for (const b of brackets) byBracket[b.label] = new Set();
  for (const c of charsWithXp) {
    const level = levelFromXp(c.xp, thresholds);
    for (const b of brackets) {
      if (level >= b.min && level <= b.max) {
        byBracket[b.label].add(c[keyField]);
        break;
      }
    }
  }
  return byBracket;
}

// Level brackets from character_tiers if configured, otherwise derived from
// the tiers used in events (e.g. "3-4", "5-7").
async function loadBrackets(schema) {
  const tiersRes = await pool.query(
    `SELECT minimum_level, maximum_level FROM ${schema}.character_tiers ORDER BY minimum_level;`
  );
  if (tiersRes.rows.length > 0) {
    return tiersRes.rows.map((t) => ({
      label: `${t.minimum_level}-${t.maximum_level}`,
      min: t.minimum_level,
      max: t.maximum_level,
    }));
  }
  const eventTiersRes = await pool.query(
    `SELECT DISTINCT tier FROM ${schema}.events WHERE tier ~ '^\\d+-\\d+$' ORDER BY tier;`
  );
  return eventTiersRes.rows.map((r) => {
    const [min, max] = r.tier.split("-").map(Number);
    return { label: r.tier, min, max };
  }).sort((a, b) => a.min - b.min);
}

async function getActivePcStats(guildId) {
  validateGuildId(guildId);
  const schema = `guild${guildId}`;

  // Get the levels table to compute level from XP
  const thresholds = await loadLevelThresholds(schema);

  // Get characters with their XP, excluding PCs owned by players inactive 90+ days
  const hasPlayers = await hasPlayersTable(guildId);
  const charsQuery = hasPlayers
    ? `SELECT c.character_id, c.xp FROM ${schema}.characters c
       JOIN ${schema}.players p ON c.player_id = p.player_id
       WHERE p.is_member = TRUE AND p.inactive_days IS NULL;`
    : `SELECT character_id, xp FROM ${schema}.characters;`;
  const charsRes = await pool.query(charsQuery);

  const brackets = await loadBrackets(schema);

  const charsByBracket = bucketCharactersByLevel(charsRes.rows, brackets, thresholds);

  // Get distinct PCs in active events with their current XP, then bucket by PC
  // level (not event tier) so participants in Open / mismatched-tier events
  // still count under their character's bracket.
  const activeQuery = hasPlayers
    ? `SELECT DISTINCT c.character_id, c.xp
       FROM ${schema}.event_participants ep
       JOIN ${schema}.events e ON ep.event_id = e.event_id
       JOIN ${schema}.characters c ON ep.character_id = c.character_id
       JOIN ${schema}.players p ON c.player_id = p.player_id
       WHERE e.status = 'active'
         AND (ep.removal_reason IS NULL OR ep.removal_reason = 'death')
         AND p.is_member = TRUE
         AND p.inactive_days IS NULL;`
    : `SELECT DISTINCT c.character_id, c.xp
       FROM ${schema}.event_participants ep
       JOIN ${schema}.events e ON ep.event_id = e.event_id
       JOIN ${schema}.characters c ON ep.character_id = c.character_id
       WHERE e.status = 'active'
         AND (ep.removal_reason IS NULL OR ep.removal_reason = 'death');`;
  const activeRes = await pool.query(activeQuery);
  const inEventsByBracket = bucketCharactersByLevel(activeRes.rows, brackets, thresholds);

  // Distinct active players (with PCs) who currently have ZERO PCs in any
  // active event, bucketed by the levels of the PCs they own. A player with
  // PCs in multiple brackets appears in each of those brackets exactly once;
  // a player with two PCs in the same bracket still counts as one. Disjoint
  // from inEventsByBracket — no player appears in both.
  let sittingOutByBracket = {};
  for (const b of brackets) sittingOutByBracket[b.label] = new Set();
  let totalSittingOutPlayers = 0;
  if (hasPlayers) {
    const sittingOutRes = await pool.query(
      `SELECT c.player_id, c.character_id, c.xp
       FROM ${schema}.characters c
       JOIN ${schema}.players p ON c.player_id = p.player_id
       WHERE p.is_member = TRUE
         AND p.inactive_days IS NULL
         AND NOT EXISTS (
           SELECT 1
           FROM ${schema}.event_participants ep
           JOIN ${schema}.events e ON ep.event_id = e.event_id
           JOIN ${schema}.characters c2 ON ep.character_id = c2.character_id
           WHERE e.status = 'active'
             AND (ep.removal_reason IS NULL OR ep.removal_reason = 'death')
             AND c2.player_id = c.player_id
         );`
    );
    sittingOutByBracket = bucketCharactersByLevel(sittingOutRes.rows, brackets, thresholds, "player_id");
    totalSittingOutPlayers = new Set(sittingOutRes.rows.map((r) => r.player_id)).size;
  }

  // Days since last event started per tier
  const lastEventRes = await pool.query(
    `SELECT tier, MAX(start_date) as last_start
     FROM ${schema}.events
     GROUP BY tier;`
  );
  const lastEventByTier = {};
  for (const row of lastEventRes.rows) {
    const daysSince = Math.ceil((new Date() - new Date(row.last_start)) / (1000 * 60 * 60 * 24));
    lastEventByTier[row.tier] = daysSince;
  }

  // Build result
  const rows = brackets.map((b) => {
    const activePcs = charsByBracket[b.label].size;
    const inEvents = inEventsByBracket[b.label].size;
    const pctInEvents = activePcs > 0 ? ((inEvents / activePcs) * 100).toFixed(1) : "0.0";
    const daysSince = lastEventByTier[b.label] != null ? lastEventByTier[b.label] : null;
    return {
      bracket: b.label,
      active_pcs: activePcs,
      in_events: inEvents,
      pct_in_events: pctInEvents,
      sitting_out_players: sittingOutByBracket[b.label].size,
      days_since_last: daysSince,
    };
  });

  const totalPcs = rows.reduce((s, r) => s + r.active_pcs, 0);
  const totalInEvents = rows.reduce((s, r) => s + r.in_events, 0);

  // Total players and active members from players table
  let totalPlayers = 0;
  let totalActiveMembers = 0;
  if (await hasPlayersTable(guildId)) {
    // Restrict to members with at least one PC — matches getPlayerStats.
    const playersRes = await pool.query(
      `SELECT
        COUNT(*) FILTER (WHERE is_member = TRUE AND has_pc) as total_members,
        COUNT(*) FILTER (WHERE is_member = TRUE AND has_pc AND inactive_days IS NULL) as active_members
       FROM (
         SELECT pl.is_member, pl.inactive_days,
                EXISTS (SELECT 1 FROM ${schema}.characters c WHERE c.player_id = pl.player_id) AS has_pc
         FROM ${schema}.players pl
       ) p;`
    );
    totalPlayers = parseInt(playersRes.rows[0].total_members) || 0;
    totalActiveMembers = parseInt(playersRes.rows[0].active_members) || 0;
  }

  // Active players (member, not inactive 90+) with at least one PC currently in
  // an active event. Dropped participations don't count — that PC is no longer
  // "in" the event.
  const activePlayers = await pool.query(
    `SELECT COUNT(DISTINCT p.player_id) as active_players
     FROM ${schema}.event_participants ep
     JOIN ${schema}.events e ON ep.event_id = e.event_id
     JOIN ${schema}.players p ON COALESCE(ep.player_id, (
       SELECT c.player_id FROM ${schema}.characters c WHERE c.character_id = ep.character_id
     )) = p.player_id
     WHERE e.status = 'active'
       AND (ep.removal_reason IS NULL OR ep.removal_reason = 'death')
       AND p.is_member = TRUE
       AND p.inactive_days IS NULL;`
  );
  const totalActivePlayers = parseInt(activePlayers.rows[0].active_players) || 0;

  return { rows, totalPcs, totalInEvents, totalPlayers, totalActivePlayers, totalActiveMembers, totalSittingOutPlayers };
}

async function getDmStats(guildId, dateRange = {}) {
  validateGuildId(guildId);
  const schema = `guild${guildId}`;
  const { conditions, params } = buildDateFilter(1, dateRange, "e");
  const eventWhere = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

  // Get all DMs with their event counts and durations, grouped by user_id
  // so name changes don't split a DM's stats across multiple rows
  const hasPlayers = await hasPlayersTable(guildId);
  const dmJoin = hasPlayers
    ? `LEFT JOIN ${schema}.players p ON ed.user_id = p.player_id`
    : "";
  const dmNameCol = hasPlayers
    ? `COALESCE(p.display_name, ed.username) as username`
    : `ed.username`;
  const res = await pool.query(
    `SELECT
      ed.user_id,
      ${dmNameCol},
      COUNT(*) as events_started,
      COUNT(*) FILTER (WHERE e.status = 'completed') as completed_events,
      COUNT(*) FILTER (WHERE e.status = 'active') as active_events,
      MAX(e.start_date) as latest_start,
      MAX(e.end_date) FILTER (WHERE e.status = 'completed') as latest_end,
      -- durations for completed events only
      ARRAY_AGG(
        CASE WHEN e.status = 'completed' AND e.end_date IS NOT NULL
          THEN (e.end_date - e.start_date)
          ELSE NULL
        END
      ) as durations,
      -- avg XP: use avg of participant counts * avg party xp? We'll compute avg_xp from event data
      COALESCE(AVG(
        CASE WHEN e.status = 'completed' AND e.end_date IS NOT NULL
          THEN (e.end_date - e.start_date)
          ELSE NULL
        END
      ), 0) as mean_duration
     FROM ${schema}.event_dms ed
     JOIN ${schema}.events e ON ed.event_id = e.event_id
     ${dmJoin}
     ${eventWhere}
     GROUP BY ed.user_id, ${hasPlayers ? "COALESCE(p.display_name, ed.username)" : "ed.username"}
     ORDER BY events_started DESC;`,
    params
  );

  const dmRows = res.rows.map((row) => {
    // Filter out nulls for duration calculations
    const durations = (row.durations || []).filter((d) => d !== null);
    const meanDuration = durations.length > 0
      ? (durations.reduce((s, d) => s + d, 0) / durations.length).toFixed(1)
      : null;
    const medianDuration = durations.length > 0
      ? (() => {
          const sorted = [...durations].sort((a, b) => a - b);
          const mid = Math.floor(sorted.length / 2);
          return sorted.length % 2 === 0
            ? ((sorted[mid - 1] + sorted[mid]) / 2).toFixed(0)
            : sorted[mid].toString();
        })()
      : null;
    const eventDays = durations.length > 0
      ? Math.round(parseFloat(row.events_started) * parseFloat(meanDuration))
      : 0;

    const activeCount = parseInt(row.active_events);
    const daysSinceLastClose = activeCount > 0
      ? 0
      : row.latest_end
        ? Math.ceil((new Date() - new Date(row.latest_end)) / (1000 * 60 * 60 * 24))
        : null;

    return {
      username: row.username,
      latest_start: row.latest_start,
      days_since_last_close: daysSinceLastClose,
      events_started: parseInt(row.events_started),
      completed_events: parseInt(row.completed_events),
      active_events: activeCount,
      mean_duration: meanDuration,
      median_duration: medianDuration,
      event_days: eventDays,
    };
  });

  return dmRows;
}

async function hasPlayersTable(guildId) {
  validateGuildId(guildId);
  const schema = `guild${guildId}`;
  const res = await pool.query(
    `SELECT EXISTS (
      SELECT FROM information_schema.tables
      WHERE table_schema = $1 AND table_name = 'players'
    );`,
    [schema]
  );
  return res.rows[0].exists;
}

async function getPlayerStats(guildId) {
  validateGuildId(guildId);
  const schema = `guild${guildId}`;

  const exists = await hasPlayersTable(guildId);
  if (!exists) {
    return {
      total_members: "0", active_members: "0",
      inactive_60: "0", inactive_90: "0",
      inactive_180: "0", inactive_365: "0",
      departed_members: "0"
    };
  }

  // The four "in-server" counts (total/active/inactive_*) restrict to members
  // who have at least one PC on file — a member without a character isn't a
  // player from the dashboard's perspective. departed_members is unfiltered.
  const res = await pool.query(
    `WITH p AS (
       SELECT pl.is_member, pl.inactive_days,
              EXISTS (SELECT 1 FROM ${schema}.characters c WHERE c.player_id = pl.player_id) AS has_pc
       FROM ${schema}.players pl
     )
     SELECT
       COUNT(*) FILTER (WHERE is_member = TRUE AND has_pc) as total_members,
       COUNT(*) FILTER (WHERE is_member = TRUE AND has_pc AND inactive_days IS NULL) as active_members,
       COUNT(*) FILTER (WHERE is_member = TRUE AND has_pc AND inactive_days = 60) as inactive_60,
       COUNT(*) FILTER (WHERE is_member = TRUE AND has_pc AND inactive_days = 90) as inactive_90,
       COUNT(*) FILTER (WHERE is_member = TRUE AND has_pc AND inactive_days = 180) as inactive_180,
       COUNT(*) FILTER (WHERE is_member = TRUE AND has_pc AND inactive_days = 365) as inactive_365,
       COUNT(*) FILTER (WHERE is_member = FALSE) as departed_members
     FROM p;`
  );

  return res.rows[0];
}

async function searchPlayersAndCharacters(guildId, q, { limit = 50 } = {}) {
  validateGuildId(guildId);
  const schema = `guild${guildId}`;
  const pattern = `%${q}%`;
  const qLower = q.toLowerCase();

  // Players: SQL is a broad ILIKE on raw display_name to gather candidates,
  // then the JS post-filter applies the canonical xpholder/utils/playerName
  // formatter and keeps only rows whose RENDERED name actually contains the
  // query. This is the single source of truth for "what the dashboard shows
  // as a player's name" — previously we tried to mirror the formatter in
  // SQL but kept missing edge cases (e.g. "NechamaM Ayala Wiz 9 UTC-8"
  // strips to "NechamaM" via the formatter's "split-on-space-when-has-digit"
  // rule, which is awkward to express in SQL). Bumping the SQL fetch to
  // ~4× the result limit absorbs noise lost to the post-filter.
  const sqlFetch = limit * 4;
  const playersRes = await pool.query(
    `SELECT
      p.player_id,
      p.display_name,
      p.username,
      p.is_member,
      p.inactive_days,
      COUNT(DISTINCT c.character_id) AS pc_count,
      COUNT(DISTINCT ae.character_id) AS active_event_count
    FROM ${schema}.players p
    LEFT JOIN ${schema}.characters c ON c.player_id = p.player_id
    LEFT JOIN (
      SELECT ep.character_id
      FROM ${schema}.event_participants ep
      JOIN ${schema}.events e ON ep.event_id = e.event_id
      WHERE e.status = 'active'
    ) ae ON ae.character_id = c.character_id
    WHERE COALESCE(p.display_name, '') ILIKE $1
       OR COALESCE(p.username, '') ILIKE $1
    GROUP BY p.player_id
    ORDER BY p.is_member DESC, LOWER(COALESCE(p.display_name, p.username)) ASC
    LIMIT $2;`,
    [pattern, sqlFetch]
  );

  const filteredPlayers = playersRes.rows
    .filter((row) => {
      const formatted = playerName(row.display_name, row.username);
      return formatted && formatted.toLowerCase().includes(qLower);
    })
    .slice(0, limit);

  const charactersRes = await pool.query(
    `SELECT
      c.character_id,
      c.character_index,
      c.name AS character_name,
      c.player_id,
      p.display_name AS owner_display_name,
      p.username AS owner_username,
      ae.event_id AS active_event_id,
      ae.event_name AS active_event_name
    FROM ${schema}.characters c
    LEFT JOIN ${schema}.players p ON p.player_id = c.player_id
    LEFT JOIN (
      SELECT ep.character_id, e.event_id, e.name AS event_name
      FROM ${schema}.event_participants ep
      JOIN ${schema}.events e ON ep.event_id = e.event_id
      WHERE e.status = 'active'
    ) ae ON ae.character_id = c.character_id
    WHERE c.name ILIKE $1
    ORDER BY LOWER(c.name) ASC
    LIMIT $2;`,
    [pattern, limit]
  );

  return {
    players: filteredPlayers,
    characters: charactersRes.rows,
  };
}

async function getPlayerDetail(guildId, playerId) {
  validateGuildId(guildId);
  const schema = `guild${guildId}`;

  const playerRes = await pool.query(
    `SELECT player_id, display_name, username, is_member, inactive_days, first_seen, last_seen
     FROM ${schema}.players WHERE player_id = $1;`,
    [playerId]
  );
  if (playerRes.rows.length === 0) return null;

  const thresholds = await loadLevelThresholds(schema);

  const pcsRes = await pool.query(
    `SELECT
      c.character_id,
      c.character_index,
      c.name,
      c.xp,
      ae.event_id   AS active_event_id,
      ae.event_name AS active_event_name,
      ae.event_tier AS active_event_tier
    FROM ${schema}.characters c
    LEFT JOIN (
      SELECT ep.character_id, e.event_id, e.name AS event_name, e.tier AS event_tier
      FROM ${schema}.event_participants ep
      JOIN ${schema}.events e ON ep.event_id = e.event_id
      WHERE e.status = 'active'
    ) ae ON ae.character_id = c.character_id
    WHERE c.player_id = $1
    ORDER BY c.character_index ASC;`,
    [playerId]
  );

  const pcs = pcsRes.rows.map((row) => ({
    ...row,
    level: levelFromXp(row.xp, thresholds),
  }));

  return {
    player: playerRes.rows[0],
    pcs,
  };
}

async function getPlayerHistoryByName(guildId, playerId) {
  validateGuildId(guildId);
  const schema = `guild${guildId}`;

  // Group by event_participants.character_name (the snapshot taken at join time)
  // rather than character_id. character_id is a player-slot identifier
  // (playerId-N), and the same slot can be reused for different PCs over time
  // (retire+recreate, slot reassignment). The snapshot name is the only
  // period-correct way to attribute an event to a specific PC. PCs that have
  // since been renamed will not match — accepted trade-off per spec.
  const res = await pool.query(
    `SELECT
      ep.character_id,
      ep.character_name,
      e.event_id,
      e.name,
      e.tier,
      e.event_type,
      e.start_date,
      e.end_date,
      dms.dm_names
     FROM ${schema}.event_participants ep
     JOIN ${schema}.events e ON ep.event_id = e.event_id
     LEFT JOIN (
       SELECT event_id, string_agg(username, ', ') AS dm_names
       FROM ${schema}.event_dms
       GROUP BY event_id
     ) dms ON dms.event_id = e.event_id
     WHERE ep.player_id = $1 AND e.status = 'completed'
     ORDER BY ep.character_name, e.start_date DESC;`,
    [playerId]
  );

  const byName = new Map();
  for (const row of res.rows) {
    if (row.character_name == null) continue;
    if (!byName.has(row.character_name)) {
      byName.set(row.character_name, []);
    }
    byName.get(row.character_name).push(row);
  }
  return byName;
}

// XP still needed to reach the next level, or null at max level / end of table.
function xpToNextLevel(xp, level, thresholds) {
  if (level >= 20 || level >= thresholds.length) return null;
  return Math.max(0, thresholds[level] - xp);
}

function bracketForLevel(level, brackets) {
  const b = brackets.find((br) => level >= br.min && level <= br.max);
  return b ? b.label : null;
}

// Rank for "days since last event" sorting: never-played PCs wait longest,
// PCs currently in an event wait least.
function waitRank(pc) {
  if (pc.event_id != null) return -1;
  if (pc.days_since_last == null) return Infinity;
  return pc.days_since_last;
}

const PC_SORTS = {
  days: (pc) => waitRank(pc),
  level: (pc) => pc.xp,
  name: (pc) => (pc.name || "").toLowerCase(),
  player: (pc) => (pc.player_name || "").toLowerCase(),
};

// Pure filter + sort for the /pcs page. Options come straight from the query
// string; unknown values fall back to defaults.
function filterAndSortPcs(pcs, { q, tier, minLevel, maxLevel, status, sort, dir } = {}) {
  const sortKey = PC_SORTS[sort] ? sort : "days";
  const defaultDir = sortKey === "days" ? "desc" : "asc";
  const direction = dir === "asc" || dir === "desc" ? dir : defaultDir;
  const min = Number.isInteger(minLevel) ? minLevel : null;
  const max = Number.isInteger(maxLevel) ? maxLevel : null;
  const needle = (q || "").trim().toLowerCase();

  const filtered = pcs.filter((pc) => {
    if (needle
      && !(pc.name || "").toLowerCase().includes(needle)
      && !(pc.player_name || "").toLowerCase().includes(needle)) return false;
    if (tier && pc.tier !== tier) return false;
    if (min != null && pc.level < min) return false;
    if (max != null && pc.level > max) return false;
    if (status === "available" && pc.event_id != null) return false;
    if (status === "in_event" && pc.event_id == null) return false;
    return true;
  });

  const keyFn = PC_SORTS[sortKey];
  const sign = direction === "asc" ? 1 : -1;
  return filtered.sort((a, b) => {
    const ka = keyFn(a);
    const kb = keyFn(b);
    if (ka < kb) return -sign;
    if (ka > kb) return sign;
    return (a.name || "").localeCompare(b.name || "");
  });
}

// Every PC owned by a current member with no inactivity flag (same scope as
// the home page), with level, tier, current event, and days since their last
// completed event.
async function getPcRoster(guildId) {
  validateGuildId(guildId);
  const schema = `guild${guildId}`;

  const [thresholds, brackets] = await Promise.all([
    loadLevelThresholds(schema),
    loadBrackets(schema),
  ]);

  // Current event: dropped participations don't count (death does, matching
  // the home page). Rules allow only one; if not, take the most recent join.
  // The join-time name must match too: retiring a PC leaves its active
  // participation behind, and a new PC can reuse the character_id slot.
  // Last event: matched on player_id + join-time character_name, like the
  // player page, so a reused character slot doesn't inherit old history.
  // Legacy rows with no character_name snapshot fall back to character_id,
  // as guildService does with COALESCE(ep.character_name, c.name).
  const res = await pool.query(
    `SELECT
      c.character_id,
      c.name,
      c.xp,
      c.player_id,
      p.display_name,
      p.username,
      ae.event_id,
      ae.event_name,
      last.last_date,
      CURRENT_DATE - last.last_date AS days_since_last
    FROM ${schema}.characters c
    JOIN ${schema}.players p ON p.player_id = c.player_id
    LEFT JOIN LATERAL (
      SELECT e.event_id, e.name AS event_name
      FROM ${schema}.event_participants ep
      JOIN ${schema}.events e ON ep.event_id = e.event_id
      WHERE ep.character_id = c.character_id
        AND (ep.character_name IS NULL OR ep.character_name = c.name)
        AND e.status = 'active'
        AND (ep.removal_reason IS NULL OR ep.removal_reason = 'death')
      ORDER BY ep.joined_at DESC
      LIMIT 1
    ) ae ON TRUE
    LEFT JOIN LATERAL (
      SELECT MAX(COALESCE(e.end_date, e.start_date)) AS last_date
      FROM ${schema}.event_participants ep
      JOIN ${schema}.events e ON ep.event_id = e.event_id
      WHERE ((ep.player_id = c.player_id AND ep.character_name = c.name)
          OR (ep.character_name IS NULL AND ep.character_id = c.character_id))
        AND e.status = 'completed'
        AND (ep.removal_reason IS NULL OR ep.removal_reason = 'death')
    ) last ON TRUE
    WHERE p.is_member = TRUE AND p.inactive_days IS NULL;`
  );

  const pcs = res.rows.map((row) => {
    const level = levelFromXp(row.xp, thresholds);
    return {
      ...row,
      player_name: playerName(row.display_name, row.username),
      level,
      tier: bracketForLevel(level, brackets),
      xp_to_next: xpToNextLevel(row.xp, level, thresholds),
      days_since_last: row.days_since_last == null ? null : Number(row.days_since_last),
    };
  });

  return { pcs, brackets };
}

module.exports = { pool, getRegisteredGuilds, getGuildConfig, getEventStats, getEvents, getEvent, getDroppedParticipants, hasEventsTable, getActivePcStats, getDmStats, hasPlayersTable, getPlayerStats, loadLevelThresholds, levelFromXp, bucketCharactersByLevel, searchPlayersAndCharacters, getPlayerDetail, getPlayerHistoryByName, getPcRoster, filterAndSortPcs, xpToNextLevel, bracketForLevel };
