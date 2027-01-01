const test = require("node:test");
const assert = require("node:assert/strict");
const { setup, mockResponse } = require("./helpers/mockModules");

const FACULTY_ID = 7;
const OTHER_FACULTY_ID = 8;

function buildPrisma({ subjects, enrollments, pastSessions = [] }) {
  const attendanceCreates = [];
  const enrollmentRows = enrollments.map((e) => ({ ...e }));

  return {
    attendanceCreates,
    enrollmentRows,
    subject: {
      findFirst: async ({ where }) =>
        subjects.find((s) => s.id === where.id && s.facultyId === where.facultyId) || null,
    },
    enrollment: {
      findMany: async ({ where }) => {
        return enrollmentRows.filter((e) => {
          if (where.subjectId !== undefined && e.subjectId !== where.subjectId) return false;
          if (where.status !== undefined && e.status !== where.status) return false;
          if (where.studentId?.in && !where.studentId.in.includes(e.studentId)) return false;
          return true;
        });
      },
      createMany: async ({ data }) => {
        for (const row of data) {
          enrollmentRows.push({ id: enrollmentRows.length + 1, ...row });
        }
        return { count: data.length };
      },
      updateMany: async ({ where, data }) => {
        let count = 0;
        for (const row of enrollmentRows) {
          if (
            row.subjectId === where.subjectId &&
            (!where.studentId?.in || where.studentId.in.includes(row.studentId))
          ) {
            Object.assign(row, data);
            count++;
          }
        }
        return { count };
      },
    },
    session: {
      findMany: async ({ where }) =>
        pastSessions.filter((s) => s.subjectId === where.subjectId && s.isActive === where.isActive),
    },
    leaveRequest: {
      findMany: async () => [],
    },
    attendance: {
      createMany: async ({ data }) => {
        attendanceCreates.push(...data);
        return { count: data.length };
      },
    },
  };
}

async function callCopy(prisma, subjectId, body, userId = FACULTY_ID) {
  const { load } = setup(prisma);
  const controller = load("controllers/enrollmentController.js");
  const res = mockResponse();
  await controller.copyStudents(
    { params: { subjectId: String(subjectId) }, body, user: { userId } },
    res,
    (err) => {
      throw err;
    }
  );
  return res;
}

test("copyStudents rejects copying from the same subject or empty studentIds", async () => {
  const prisma = buildPrisma({
    subjects: [{ id: 1, facultyId: FACULTY_ID }],
    enrollments: [],
  });

  const sameRes = await callCopy(prisma, 1, { sourceSubjectId: 1 });
  assert.equal(sameRes.statusCode, 400);

  const emptyRes = await callCopy(prisma, 1, { sourceSubjectId: 2, studentIds: [] });
  assert.equal(emptyRes.statusCode, 400);
});

test("copyStudents blocks copying from another faculty's subject", async () => {
  const prisma = buildPrisma({
    subjects: [
      { id: 1, facultyId: FACULTY_ID },
      { id: 2, facultyId: OTHER_FACULTY_ID },
    ],
    enrollments: [{ id: 1, subjectId: 2, studentId: 101, status: "APPROVED" }],
  });

  const res = await callCopy(prisma, 1, { sourceSubjectId: 2 });
  assert.equal(res.statusCode, 403);
});

test("copyStudents imports selected approved students, promotes pending, and backfills absences", async () => {
  const prisma = buildPrisma({
    subjects: [
      { id: 1, facultyId: FACULTY_ID },
      { id: 2, facultyId: FACULTY_ID },
    ],
    enrollments: [
      // Source subject 1: 101, 102, 103 approved; 104 pending (ignored)
      { id: 1, subjectId: 1, studentId: 101, status: "APPROVED" },
      { id: 2, subjectId: 1, studentId: 102, status: "APPROVED" },
      { id: 3, subjectId: 1, studentId: 103, status: "APPROVED" },
      { id: 4, subjectId: 1, studentId: 104, status: "PENDING" },
      // Target subject 2 already has 101 APPROVED and 102 PENDING
      { id: 5, subjectId: 2, studentId: 101, status: "APPROVED" },
      { id: 6, subjectId: 2, studentId: 102, status: "PENDING" },
    ],
    pastSessions: [{ id: 50, subjectId: 2, isActive: false, startTime: new Date("2026-12-20T10:00:00Z") }],
  });

  const res = await callCopy(prisma, 2, { sourceSubjectId: 1, studentIds: [101, 102, 103, 104] });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.copied, 2); // 102 promoted + 103 created (101 already approved, 104 not approved in source)
  assert.equal(res.body.alreadyEnrolled, 1);

  const targetApproved = prisma.enrollmentRows
    .filter((e) => e.subjectId === 2 && e.status === "APPROVED")
    .map((e) => e.studentId)
    .sort((a, b) => a - b);
  assert.deepEqual(targetApproved, [101, 102, 103]);

  // Backfilled past lecture 50 for newly approved 102 and 103 only
  assert.deepEqual(
    prisma.attendanceCreates.map((a) => [a.sessionId, a.studentId, a.status]).sort((a, b) => a[1] - b[1]),
    [
      [50, 102, "ABSENT"],
      [50, 103, "ABSENT"],
    ]
  );
});
