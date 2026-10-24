#!/usr/bin/env node
/**
 * One-off migration: chatbot-api-server's chats into agent-api-server's database.
 *
 * Chat          -> Assignment (surface='chat')
 * Message       -> Message
 * MessageFeedback -> MessageFeedback
 *
 * The two services have separate Postgres instances, so this is a cross-database copy
 * rather than SQL in one session.
 *
 * Primary keys are preserved. That makes the script idempotent (every insert is
 * ON CONFLICT DO NOTHING) and keeps any bookmarked /chats/:id URL working.
 *
 * It is READ-ONLY against the source and additive against the target. It never deletes.
 * Dry-run by default: pass APPLY=1 to write.
 *
 * Usage (from this directory, with both databases reachable, e.g. via port-forward):
 *
 *   SOURCE_DATABASE_URL=postgresql://user:pw@127.0.0.1:5433/ps_chatbot_db \
 *   TARGET_DATABASE_URL=postgresql://user:pw@127.0.0.1:5432/boucio_agent \
 *   node migrate-chats-to-agent.mjs            # dry run, reports what it would do
 *
 *   ... APPLY=1 node migrate-chats-to-agent.mjs   # writes
 *
 * `pg` is resolved from agent-api-server's node_modules, so no new dependency is added.
 */

import { createRequire } from "module";
import path from "path";
import { fileURLToPath } from "url";

const here = path.dirname(fileURLToPath(import.meta.url));
const agentServer = path.resolve(
  here,
  "../../application/agent/agent-api-server/",
);
const require = createRequire(path.join(agentServer, "package.json"));
const { Client } = require("pg");

const SOURCE = process.env.SOURCE_DATABASE_URL;
const TARGET = process.env.TARGET_DATABASE_URL;
const APPLY = process.env.APPLY === "1";
const BATCH = parseInt(process.env.BATCH || "500", 10);

if (!SOURCE || !TARGET) {
  console.error(
    "SOURCE_DATABASE_URL and TARGET_DATABASE_URL are both required.",
  );
  process.exit(1);
}

const log = (...a) => console.log(...a);

async function main() {
  const src = new Client({ connectionString: SOURCE });
  const dst = new Client({ connectionString: TARGET });
  await src.connect();
  await dst.connect();

  try {
    // Guard: refuse to run against a target that has not had the chat-compat
    // migration applied, otherwise every insert fails halfway through.
    const cols = await dst.query(
      `SELECT column_name FROM information_schema.columns
        WHERE table_name = 'Assignment' AND column_name IN
          ('surface','summary','last_distilled_at','distilled_message_count')`,
    );
    if (cols.rowCount !== 4) {
      throw new Error(
        "Target is missing the chat-compat columns. Apply migration " +
          "20261017000000_add_chat_compat first (npm run db:deploy).",
      );
    }

    const { rows: chats } = await src.query(
      `SELECT id, title, summary, user_id, org_id, model_id, created_at, updated_at,
              metadata, last_distilled_at, distilled_message_count
         FROM "Chat" ORDER BY created_at ASC`,
    );
    log(`source: ${chats.length} chats`);

    let chatsWritten = 0;
    let chatsSkipped = 0;
    let messagesWritten = 0;
    let feedbackWritten = 0;

    for (const chat of chats) {
      const exists = await dst.query(
        `SELECT 1 FROM "Assignment" WHERE id = $1`,
        [chat.id],
      );
      if (exists.rowCount > 0) {
        chatsSkipped++;
        continue;
      }

      const { rows: messages } = await src.query(
        `SELECT id, message_group_id, role, content, user_id, model_id, created_at,
                metadata, prompt_tokens, completion_tokens, total_tokens
           FROM "Message" WHERE chat_id = $1 ORDER BY created_at ASC`,
        [chat.id],
      );
      const ids = messages.map((m) => m.id);
      const { rows: feedback } = ids.length
        ? await src.query(
            `SELECT id, message_id, rating, comment, created_at
               FROM "MessageFeedback" WHERE message_id = ANY($1::text[])`,
            [ids],
          )
        : { rows: [] };

      if (!APPLY) {
        log(
          `  would migrate chat ${chat.id} "${chat.title}" ` +
            `(${messages.length} messages, ${feedback.length} feedback)`,
        );
        chatsWritten++;
        messagesWritten += messages.length;
        feedbackWritten += feedback.length;
        continue;
      }

      // One transaction per chat: a failure leaves no half-copied conversation.
      await dst.query("BEGIN");
      try {
        // model_id moves into metadata: the model is chosen by the admin LLM
        // assignment now, and the value is kept only so the UI's picker round-trips.
        const chatMeta = {
          ...(chat.metadata && typeof chat.metadata === "object"
            ? chat.metadata
            : {}),
          ...(chat.model_id ? { model_id: chat.model_id } : {}),
          migrated_from: "chatbot-api-server",
        };

        await dst.query(
          `INSERT INTO "Assignment"
             (id, title, summary, user_id, org_id, surface, is_archived,
              metadata, settings, created_at, updated_at,
              last_distilled_at, distilled_message_count)
           VALUES ($1,$2,$3,$4,$5,'chat',false,$6,'{}'::jsonb,$7,$8,$9,$10)
           ON CONFLICT (id) DO NOTHING`,
          [
            chat.id,
            chat.title,
            chat.summary,
            chat.user_id,
            chat.org_id,
            JSON.stringify(chatMeta),
            chat.created_at,
            chat.updated_at,
            chat.last_distilled_at,
            chat.distilled_message_count ?? 0,
          ],
        );

        for (let i = 0; i < messages.length; i += BATCH) {
          for (const m of messages.slice(i, i + BATCH)) {
            const msgMeta = {
              ...(m.metadata && typeof m.metadata === "object"
                ? m.metadata
                : {}),
              ...(m.model_id ? { model_name: m.model_id } : {}),
              ...(m.message_group_id
                ? { message_group_id: m.message_group_id }
                : {}),
            };
            await dst.query(
              `INSERT INTO "Message"
                 (id, assignment_id, role, content, created_at, metadata, provenance,
                  prompt_tokens, completion_tokens, total_tokens)
               VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
               ON CONFLICT (id) DO NOTHING`,
              [
                m.id,
                chat.id,
                m.role,
                m.content,
                m.created_at,
                JSON.stringify(msgMeta),
                JSON.stringify({ migrated: true }),
                m.prompt_tokens ?? 0,
                m.completion_tokens ?? 0,
                m.total_tokens ?? 0,
              ],
            );
            messagesWritten++;
          }
        }

        for (const f of feedback) {
          await dst.query(
            `INSERT INTO "MessageFeedback"
               (id, message_id, rating, comment, created_at)
             VALUES ($1,$2,$3,$4,$5)
             ON CONFLICT (message_id) DO NOTHING`,
            [f.id, f.message_id, f.rating, f.comment, f.created_at],
          );
          feedbackWritten++;
        }

        await dst.query("COMMIT");
        chatsWritten++;
      } catch (err) {
        await dst.query("ROLLBACK");
        throw new Error(`chat ${chat.id} failed: ${err.message}`);
      }
    }

    log("");
    log(APPLY ? "=== applied ===" : "=== dry run, nothing written ===");
    log(`chats:    ${chatsWritten} migrated, ${chatsSkipped} already present`);
    log(`messages: ${messagesWritten}`);
    log(`feedback: ${feedbackWritten}`);

    if (APPLY) {
      // Row-count verification against the source, which is what to eyeball.
      const srcCounts = await src.query(
        `SELECT (SELECT count(*) FROM "Chat") AS chats,
                (SELECT count(*) FROM "Message") AS messages,
                (SELECT count(*) FROM "MessageFeedback") AS feedback`,
      );
      const dstCounts = await dst.query(
        `SELECT (SELECT count(*) FROM "Assignment" WHERE surface = 'chat') AS chats,
                (SELECT count(*) FROM "Message" m
                   JOIN "Assignment" a ON a.id = m.assignment_id
                  WHERE a.surface = 'chat') AS messages,
                (SELECT count(*) FROM "MessageFeedback" f
                   JOIN "Message" m ON m.id = f.message_id
                   JOIN "Assignment" a ON a.id = m.assignment_id
                  WHERE a.surface = 'chat') AS feedback`,
      );
      log("");
      log("verification (source -> target, chat surface only):");
      for (const k of ["chats", "messages", "feedback"]) {
        const a = Number(srcCounts.rows[0][k]);
        const b = Number(dstCounts.rows[0][k]);
        log(`  ${k.padEnd(9)} ${a} -> ${b} ${a === b ? "OK" : "MISMATCH"}`);
      }
      log("");
      log("The source database is untouched. Keep it until you have spot-checked");
      log("a conversation in the UI; deleting it needs a separate, explicit decision.");
    }
  } finally {
    await src.end().catch(() => {});
    await dst.end().catch(() => {});
  }
}

main().catch((err) => {
  console.error("migration failed:", err.message);
  process.exit(1);
});
