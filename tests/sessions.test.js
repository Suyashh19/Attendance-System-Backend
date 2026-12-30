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
