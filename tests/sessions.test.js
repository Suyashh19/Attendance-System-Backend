const test = require("node:test");
const assert = require("node:assert/strict");
const { setup, mockResponse } = require("./helpers/mockModules");

const FACULTY_ID = 7;
const OTHER_FACULTY_ID = 8;

function buildPrisma(initialSessions, initialAttendances = []) {
  const sessions = initialSessions.map((s) => ({ ...s }));
  const attendances = initialAttendances.map((a) => ({ ...a }));
  const ops = [];

  const tx = {
    attendance: {
      deleteMany: async ({ where }) => {
        ops.push(`attendance.deleteMany:${where.sessionId}`);
        let count = 0;
        for (let i = attendances.length - 1; i >= 0; i--) {
          if (attendances[i].sessionId === where.sessionId) {
            attendances.splice(i, 1);
            count++;
          }
        }
        return { count };
      },
    },
    session: {
      delete: async ({ where }) => {
        ops.push(`session.delete:${where.id}`);
        const idx = sessions.findIndex((s) => s.id === where.id);
        if (idx === -1) throw new Error("Not found");
        return sessions.splice(idx, 1)[0];
      },
    },
  };

  return {
    sessions,
    attendances,
    ops,
    session: {
      findUnique: async ({ where }) => sessions.find((s) => s.id === where.id) || null,
    },
    $transaction: async (fn) => fn(tx),
  };
}

async function callDelete(prisma, sessionId, userId = FACULTY_ID) {
  const { load, emitted } = setup(prisma);
  const controller = load("controllers/sessionController.js");
  const res = mockResponse();
  await controller.deleteSession(
    { params: { sessionId: String(sessionId) }, user: { userId } },
    res,
    (err) => {
      throw err;
    }
  );
  return { res, emitted };
}

test("deleteSession rejects invalid session id", async () => {
  const prisma = buildPrisma([]);
  const { res } = await callDelete(prisma, "abc");
  assert.equal(res.statusCode, 400);
});

test("deleteSession returns 404 when lecture does not exist", async () => {
  const prisma = buildPrisma([]);
  const { res } = await callDelete(prisma, 999);
  assert.equal(res.statusCode, 404);
});

test("deleteSession blocks deleting another faculty's lecture", async () => {
  const prisma = buildPrisma([{ id: 10, subjectId: 1, facultyId: OTHER_FACULTY_ID, isActive: false }]);
  const { res } = await callDelete(prisma, 10, FACULTY_ID);
  assert.equal(res.statusCode, 403);
  assert.equal(prisma.sessions.length, 1);
});

test("deleteSession deletes attendance records before deleting closed session", async () => {
  const prisma = buildPrisma(
    [
      { id: 10, subjectId: 3, facultyId: FACULTY_ID, isActive: false },
      { id: 11, subjectId: 3, facultyId: FACULTY_ID, isActive: false },
    ],
    [
      { id: 1, sessionId: 10, studentId: 101, status: "PRESENT" },
      { id: 2, sessionId: 10, studentId: 102, status: "ABSENT" },
      { id: 3, sessionId: 11, studentId: 101, status: "PRESENT" },
    ]
  );

  const { res, emitted } = await callDelete(prisma, 10);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.sessionId, 10);
  assert.equal(res.body.subjectId, 3);
  assert.equal(res.body.deletedRecords, 2);
  assert.deepEqual(prisma.ops, ["attendance.deleteMany:10", "session.delete:10"]);
  assert.equal(prisma.sessions.length, 1);
  assert.equal(prisma.attendances.length, 1);
  assert.equal(emitted.length, 0);
});

test("deleteSession broadcasts session_ended when deleting a live lecture", async () => {
  const prisma = buildPrisma(
    [{ id: 20, subjectId: 5, facultyId: FACULTY_ID, isActive: true }],
    [{ id: 1, sessionId: 20, studentId: 101, status: "PRESENT" }]
  );

  const { res, emitted } = await callDelete(prisma, 20);
  assert.equal(res.statusCode, 200);
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].room, "subject_5");
  assert.equal(emitted[0].event, "session_ended");
  assert.equal(emitted[0].payload.sessionId, 20);
  assert.equal(emitted[0].payload.deleted, true);
});

test("getActiveSession caches active and empty lookups in RAM and updates on create/delete", async () => {
  let findFirstCalls = 0;
  const liveSession = {
    id: 30,
    subjectId: 9,
    facultyId: FACULTY_ID,
    isActive: true,
    startTime: new Date(),
    windowExpiry: new Date(Date.now() + 30000),
    subject: { name: "Algorithms", code: "CS301" },
  };
  const sessions = [];

  const prisma = {
    session: {
      findFirst: async ({ where }) => {
        findFirstCalls++;
        return sessions.find((s) => s.subjectId === where.subjectId && s.isActive) || null;
      },
      findUnique: async ({ where }) => sessions.find((s) => s.id === where.id) || null,
      create: async ({ data }) => {
        const created = { ...liveSession, ...data, id: 30 };
        sessions.push(created);
        return created;
      },
    },
    $transaction: async (fn) =>
      fn({
        attendance: { deleteMany: async () => ({ count: 0 }) },
        session: {
          delete: async ({ where }) => {
            const idx = sessions.findIndex((s) => s.id === where.id);
            return sessions.splice(idx, 1)[0];
          },
        },
      }),
  };

  const { load } = setup(prisma);
  const sessionService = load("services/sessionService.js");
  const controller = load("controllers/sessionController.js");

  // 1. Concurrent empty lookups hit DB only once
  const emptyResults = await Promise.all([
    sessionService.getActiveSession(9),
    sessionService.getActiveSession(9),
    sessionService.getActiveSession(9),
  ]);
  assert.deepEqual(emptyResults, [null, null, null]);
  assert.equal(findFirstCalls, 1);

  // 2. Starting a session immediately warms the RAM cache without needing another DB query
  await sessionService.createSession({ subjectId: 9, facultyId: FACULTY_ID, windowSeconds: 30 });
  const burstResults = await Promise.all([
    sessionService.getActiveSession(9),
    sessionService.getActiveSession(9),
    sessionService.getActiveSession(9),
  ]);
  assert.equal(burstResults[0].id, 30);
  assert.equal(burstResults[2].id, 30);
  assert.equal(findFirstCalls, 1);

  // 3. Deleting the live lecture invalidates the RAM cache cleanly
  const res = mockResponse();
  await controller.deleteSession(
    { params: { sessionId: "30" }, user: { userId: FACULTY_ID } },
    res,
    (err) => {
      throw err;
    }
  );
  assert.equal(res.statusCode, 200);
  const afterDelete = await sessionService.getActiveSession(9);
  assert.equal(afterDelete, null);
  assert.equal(findFirstCalls, 2);
});
