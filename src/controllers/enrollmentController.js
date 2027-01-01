/**
 * controllers/enrollmentController.js
 */

const prisma = require("../config/db");
const { backfillPastAbsences } = require("../services/attendanceService");

// Faculty enrolls a student (via numeric IDs)
exports.enrollStudent = async (req, res, next) => {
  try {
    const { subjectId, studentId } = req.body;

    const subject = await prisma.subject.findFirst({
      where: { id: Number(subjectId), facultyId: req.user.userId },
    });
    if (!subject) {
      return res.status(403).json({ error: "Unauthorized for this subject" });
    }

    const student = await prisma.user.findFirst({
      where: { id: Number(studentId), role: "student" },
    });
    if (!student) {
      return res.status(404).json({ error: "Student not found" });
    }

    const existing = await prisma.enrollment.findFirst({
      where: { subjectId: Number(subjectId), studentId: Number(studentId) },
    });
    if (existing) {
      return res.status(400).json({ error: "Student is already enrolled in this subject" });
    }
    const enrollment = await prisma.enrollment.create({
      data: { subjectId: Number(subjectId), studentId: Number(studentId), status: "APPROVED" },
    });
    await backfillPastAbsences(Number(subjectId), Number(studentId));
    res.status(201).json({ message: "Enrollment successful", enrollment });
  } catch (err) {
    next(err);
  }
};

// Student enrolls via Subject Code (e.g. "CS101")
exports.enrollByCode = async (req, res, next) => {
  try {
    const { subjectCode } = req.body;
    const studentId = req.user.userId;
    const normalizedCode = subjectCode.trim().toUpperCase();

    const subjects = await prisma.subject.findMany({
      where: { code: normalizedCode },
    });
    
    if (subjects.length === 0) {
      return res.status(404).json({ error: "No subject found with this code" });
    }

    // Enroll in all matching subjects (Theory, Practical, etc.)
    const results = await Promise.all(subjects.map(async (subj) => {
      const existing = await prisma.enrollment.findFirst({
        where: { subjectId: subj.id, studentId },
      });
      
      if (!existing) {
        return prisma.enrollment.create({
          data: { subjectId: subj.id, studentId },
        });
      }
      return null;
    }));

    const enrolledCount = results.filter(r => !!r).length;

    if (enrolledCount === 0) {
      return res.status(400).json({ error: "You have already requested or joined this class" });
    }

    res.status(201).json({
      message: `Request sent for ${enrolledCount} class(es). Waiting for faculty approval.`,
      subjects: subjects.map(s => s.name)
    });
  } catch (err) {
    next(err);
  }
};

// Get all enrolled students for a specific subject (Faculty only)
exports.getSubjectEnrollments = async (req, res, next) => {
  try {
    const subjectId = Number(req.params.subjectId);

    const subject = await prisma.subject.findFirst({
      where: { id: subjectId, facultyId: req.user.userId },
    });
    if (!subject) {
      return res.status(403).json({ error: "Unauthorized for this subject" });
    }

    const enrollments = await prisma.enrollment.findMany({
      where: { subjectId },
      include: {
        student: { select: { id: true, name: true, prn: true, email: true, devicePlatform: true } },
      },
      orderBy: { enrolledAt: "asc" },
    });

    res.json({
      subjectId,
      students: enrollments.map((e) => ({
        ...e.student,
        status: e.status,
      })),
    });
  } catch (err) {
    next(err);
  }
};

// Student unenrolls from a subject
exports.unenrollSubject = async (req, res, next) => {
  try {
    const subjectId = Number(req.params.subjectId);
    const studentId = req.user.userId;

    const enrollment = await prisma.enrollment.findFirst({
      where: { subjectId, studentId },
    });

    if (!enrollment) {
      return res.status(404).json({ error: "You are not enrolled in this subject" });
    }

    await prisma.$transaction(async (tx) => {
      // 1. Delete student's attendance for this subject
      await tx.attendance.deleteMany({
        where: {
          studentId,
          session: { subjectId },
        },
      });

      // 2. Delete the enrollment record
      await tx.enrollment.delete({
        where: { id: enrollment.id },
      });
    });

    res.json({ message: "Successfully unenrolled from subject" });
  } catch (err) {
    next(err);
  }
};

// Faculty approves every waiting request for a subject in one go.
// Only PENDING requests change: students the faculty removed (REJECTED) stay removed.
exports.approveAllPending = async (req, res, next) => {
  try {
    const subjectId = Number(req.params.subjectId);

    const subject = await prisma.subject.findFirst({
      where: { id: subjectId, facultyId: req.user.userId },
    });
    if (!subject) {
      return res.status(403).json({ error: "Unauthorized for this subject" });
    }

    const pending = await prisma.enrollment.findMany({
      where: { subjectId, status: "PENDING" },
      select: { studentId: true },
    });

    const result = await prisma.enrollment.updateMany({
      where: { subjectId, status: "PENDING" },
      data: { status: "APPROVED" },
    });

    if (result.count > 0 && pending.length > 0) {
      await backfillPastAbsences(
        subjectId,
        pending.map((p) => p.studentId)
      );
    }

    res.json({ message: `Approved ${result.count} request(s)`, approved: result.count });
  } catch (err) {
    next(err);
  }
};

// Faculty updates enrollment status (Approve/Reject)
exports.updateEnrollmentStatus = async (req, res, next) => {
  try {
    const subjectId = Number(req.params.subjectId);
    const studentId = Number(req.params.studentId);
    const { status } = req.body;

    if (!["APPROVED", "REJECTED", "PENDING"].includes(status)) {
      return res.status(400).json({ error: "Invalid status value" });
    }

    // Verify faculty owns the subject
    const facultyId = req.user.userId;
    const subject = await prisma.subject.findFirst({
      where: { id: subjectId, facultyId }
    });

    if (!subject) {
      return res.status(403).json({ error: "Unauthorized for this subject" });
    }

    const enrollment = await prisma.enrollment.findUnique({
      where: { studentId_subjectId: { studentId, subjectId } },
    });
    if (!enrollment) {
      return res.status(404).json({ error: "Enrollment request not found" });
    }

    const updated = await prisma.enrollment.update({
      where: {
        studentId_subjectId: {
          studentId,
          subjectId
        }
      },
      data: { status }
    });

    if (status === "APPROVED" && enrollment.status !== "APPROVED") {
      await backfillPastAbsences(subjectId, studentId);
    }

    res.json({ 
      message: `Enrollment status updated to ${status}`, 
      enrollment: updated 
    });
  } catch (err) {
    next(err);
  }
};

// Faculty manually adds a student (e.g. iPhone student) to a subject
exports.addManualStudent = async (req, res, next) => {
  try {
    const subjectId = Number(req.params.subjectId);
    const { name, prn, email, platform = "ios" } = req.body || {};
    const facultyId = req.user.userId;

    if (!Number.isInteger(subjectId) || subjectId <= 0) {
      return res.status(400).json({ error: "Invalid subject id" });
    }

    if (!name || !name.trim()) {
      return res.status(400).json({ error: "Student name is required" });
    }

    if (!prn || !prn.trim()) {
      return res.status(400).json({ error: "PRN is required" });
    }

    if (!email || !email.trim()) {
      return res.status(400).json({ error: "Student email is required" });
    }

    const cleanName = name.trim();
    const cleanPrn = prn.trim();
    const cleanEmail = email.trim().toLowerCase();
    const cleanPlatform = String(platform).toLowerCase() === "android" ? "android" : "ios";

    // 1. Verify faculty owns the subject
    const subject = await prisma.subject.findFirst({
      where: { id: subjectId, facultyId },
    });
    if (!subject) {
      return res.status(403).json({ error: "Unauthorized for this subject" });
    }

    // 2. Check if student already exists by email or PRN
    let student = await prisma.user.findFirst({
      where: {
        OR: [
          { email: cleanEmail },
          { prn: cleanPrn },
        ],
      },
    });

    if (student) {
      if (student.role !== "student") {
        return res.status(400).json({ error: "This email is registered to a faculty account" });
      }

      student = await prisma.user.update({
        where: { id: student.id },
        data: {
          name: student.name || cleanName,
          prn: student.prn || cleanPrn,
          devicePlatform: cleanPlatform,
        },
      });
    } else {
      const bcrypt = require("bcrypt");
      const defaultPassword = `Attendance@${cleanPrn}`;
      const hashedPassword = await bcrypt.hash(defaultPassword, 10);

      student = await prisma.user.create({
        data: {
          email: cleanEmail,
          password: hashedPassword,
          role: "student",
          name: cleanName,
          prn: cleanPrn,
          devicePlatform: cleanPlatform,
        },
      });
    }

    // 3. Check enrollment
    const existingEnrollment = await prisma.enrollment.findUnique({
      where: {
        studentId_subjectId: {
          studentId: student.id,
          subjectId,
        },
      },
    });

    if (existingEnrollment) {
      if (existingEnrollment.status === "APPROVED") {
        return res.status(400).json({ error: "Student is already enrolled in this subject" });
      }

      const updated = await prisma.enrollment.update({
        where: { id: existingEnrollment.id },
        data: { status: "APPROVED" },
      });
      await backfillPastAbsences(subjectId, student.id);
      return res.json({
        message: "Student enrollment approved successfully",
        student: {
          id: student.id,
          name: student.name,
          prn: student.prn,
          email: student.email,
          devicePlatform: student.devicePlatform,
        },
        enrollment: updated,
      });
    }

    // 4. Create new APPROVED enrollment
    const enrollment = await prisma.enrollment.create({
      data: {
        studentId: student.id,
        subjectId,
        status: "APPROVED",
      },
    });
    await backfillPastAbsences(subjectId, student.id);

    res.status(201).json({
      message: "Student added and enrolled successfully",
      student: {
        id: student.id,
        name: student.name,
        prn: student.prn,
        email: student.email,
        devicePlatform: student.devicePlatform,
      },
      enrollment,
    });
  } catch (err) {
    next(err);
  }
};

// Faculty copies APPROVED students from another subject they own into this subject
exports.copyStudents = async (req, res, next) => {
  try {
    const subjectId = Number(req.params.subjectId);
    const sourceSubjectId = Number(req.body?.sourceSubjectId);
    const rawStudentIds = req.body?.studentIds;
    const facultyId = req.user.userId;

    if (!Number.isInteger(subjectId) || subjectId <= 0) {
      return res.status(400).json({ error: "Invalid target subject id" });
    }
    if (!Number.isInteger(sourceSubjectId) || sourceSubjectId <= 0) {
      return res.status(400).json({ error: "Select a valid source subject" });
    }
    if (sourceSubjectId === subjectId) {
      return res.status(400).json({ error: "Cannot copy students from the same subject" });
    }

    let filterIds = null;
    if (rawStudentIds !== undefined) {
      if (!Array.isArray(rawStudentIds)) {
        return res.status(400).json({ error: "studentIds must be an array" });
      }
      filterIds = [...new Set(rawStudentIds.map(Number).filter((id) => Number.isInteger(id) && id > 0))];
      if (filterIds.length === 0) {
        return res.status(400).json({ error: "Select at least one student to copy" });
      }
    }

    const [targetSubject, sourceSubject] = await Promise.all([
      prisma.subject.findFirst({ where: { id: subjectId, facultyId } }),
      prisma.subject.findFirst({ where: { id: sourceSubjectId, facultyId } }),
    ]);

    if (!targetSubject || !sourceSubject) {
      return res.status(403).json({ error: "You do not have permission for one of these subjects" });
    }

    const sourceEnrollments = await prisma.enrollment.findMany({
      where: {
        subjectId: sourceSubjectId,
        status: "APPROVED",
        ...(filterIds ? { studentId: { in: filterIds } } : {}),
      },
      select: { studentId: true },
    });

    const candidateIds = sourceEnrollments.map((e) => e.studentId);
    if (candidateIds.length === 0) {
      return res.json({
        message: "No approved students found to copy",
        copied: 0,
        alreadyEnrolled: 0,
      });
    }

    const existingRows = await prisma.enrollment.findMany({
      where: { subjectId, studentId: { in: candidateIds } },
      select: { studentId: true, status: true },
    });

    const existingStatus = new Map(existingRows.map((r) => [r.studentId, r.status]));
    const toCreate = candidateIds.filter((id) => !existingStatus.has(id));
    const toPromote = candidateIds.filter((id) => existingStatus.has(id) && existingStatus.get(id) !== "APPROVED");
    const alreadyEnrolled = candidateIds.length - toCreate.length - toPromote.length;
    const importedIds = [...toCreate, ...toPromote];

    if (toCreate.length > 0) {
      await prisma.enrollment.createMany({
        data: toCreate.map((studentId) => ({
          subjectId,
          studentId,
          status: "APPROVED",
        })),
        skipDuplicates: true,
      });
    }

    if (toPromote.length > 0) {
      await prisma.enrollment.updateMany({
        where: { subjectId, studentId: { in: toPromote } },
        data: { status: "APPROVED" },
      });
    }

    if (importedIds.length > 0) {
      await backfillPastAbsences(subjectId, importedIds);
    }

    res.json({
      message:
        importedIds.length > 0
          ? `Copied ${importedIds.length} ${importedIds.length === 1 ? "student" : "students"}`
          : "All selected students are already enrolled",
      copied: importedIds.length,
      alreadyEnrolled,
    });
  } catch (err) {
    next(err);
  }
};
