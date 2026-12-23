import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import mongoose from "mongoose";
import { setupTestEnv, teardownTestEnv, createUser, tokenFor } from "./helpers";

let app: any;
beforeAll(async () => {
  app = await setupTestEnv();
});
afterAll(teardownTestEnv);

async function seedChat(a: any, b: any, msgs: Array<[any, any, string, boolean]>) {
  const { ChatModel } = await import("../Models/Chat");
  const { MessageModel } = await import("../Models/Message");
  const chat = await ChatModel.create({ id_user1: a._id, id_user2: b._id });
  let t = Date.now() - 100000;
  for (const [from, to, text, read] of msgs) {
    await MessageModel.create({ id_Chat: chat._id, id_sender: from._id, id_reciver: to._id, message: text, read, createdAt: new Date((t += 1000)) });
  }
  return chat;
}

describe("P5 — /chat/my-chats (batched queries, same response)", () => {
  it("returns last message, sender and unread count per conversation", async () => {
    const me = await createUser();
    const alice = await createUser({ firstName: "Alice" });
    const bob = await createUser({ firstName: "Bob" });
    const carol = await createUser({ firstName: "Carol" });
    await seedChat(me, alice, [
      [alice, me, "salut", false],
      [me, alice, "bonjour", false],
      [alice, me, "dispo ?", false],
    ]);
    await seedChat(bob, me, [
      [bob, me, "prix ?", true],
      [me, bob, "1M", false],
    ]);
    await seedChat(me, carol, []);

    const { token } = await tokenFor(me);
    const res = await request(app).get("/api/chat/my-chats").set("Authorization", `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(res.body.chats).toHaveLength(3);
    const byName = Object.fromEntries(res.body.chats.map((c: any) => [c.otherUser.firstName, c]));

    expect(byName.Alice.lastMessage.message).toBe("dispo ?");
    expect(byName.Alice.lastMessage.id_sender.id).toBe(String(alice._id));
    expect(byName.Alice.lastMessage.id_sender.firstName).toBe("Alice");
    expect(byName.Alice.unreadCount).toBe(2);

    expect(byName.Bob.lastMessage.message).toBe("1M");
    expect(byName.Bob.lastMessage.id_sender.id).toBe(String(me._id));
    expect(byName.Bob.unreadCount).toBe(0);

    expect(byName.Carol.lastMessage).toBeNull();
    expect(byName.Carol.unreadCount).toBe(0);
    expect(typeof byName.Alice.id).toBe("string");
    expect(byName.Alice.otherUser.id).toBe(String(alice._id));
  });
});

describe("P3 — chat message validation", () => {
  it("rejects non-string, oversized and self-addressed messages", async () => {
    const me = await createUser();
    const other = await createUser();
    const chat = await seedChat(me, other, []);
    const { token } = await tokenFor(me);
    const send = (body: any) => request(app).post("/api/chat/send-message").set("Authorization", `Bearer ${token}`).send(body);

    expect((await send({ id_Chat: chat._id, id_reciver: String(other._id), message: { $gt: "" } })).status).toBe(400);
    expect((await send({ id_Chat: chat._id, id_reciver: String(other._id), message: "x".repeat(4001) })).status).toBe(400);
    expect((await send({ id_Chat: chat._id, id_reciver: String(me._id), message: "hi" })).status).toBe(400);
    expect((await send({ id_Chat: "nope", id_reciver: String(other._id), message: "hi" })).status).toBe(400);
    const ok = await send({ id_Chat: String(chat._id), id_reciver: String(other._id), message: "hi" });
    expect(ok.status).toBe(200);
  });

  it("a non-member cannot post into someone else's chat", async () => {
    const a = await createUser();
    const b = await createUser();
    const intruder = await createUser();
    const chat = await seedChat(a, b, []);
    const { token } = await tokenFor(intruder);
    const res = await request(app)
      .post("/api/chat/send-message")
      .set("Authorization", `Bearer ${token}`)
      .send({ id_Chat: String(chat._id), id_reciver: String(b._id), message: "spam" });
    expect(res.status).toBe(403);
    expect(new mongoose.Types.ObjectId()).toBeTruthy();
  });
});
