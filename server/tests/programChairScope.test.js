const bcrypt = require('bcrypt');
const request = require('supertest');
const app = require('../app');
const Department = require('../models/Department');
const MockBoardExam = require('../models/MockBoardExam');
const MockExamResult = require('../models/MockExamResult');
const Program = require('../models/Program');
const Question = require('../models/Question');
const RegistrationRequest = require('../models/RegistrationRequest');
const StudentExamAttempt = require('../models/StudentExamAttempt');
const { createUserAndToken } = require('./helpers');

let department, ownProgram, otherProgram, chair, dean;

beforeEach(async () => {
  department = await Department.create({ name: 'Engineering', code: 'ENG' });
  [ownProgram, otherProgram] = await Program.create([
    { name: 'Computer Science', code: 'CS', department: department._id },
    { name: 'Civil Engineering', code: 'CE', department: department._id },
  ]);
  chair = await createUserAndToken({
    role: 'program_chair', email: 'scope-chair@example.com', department: department._id, program: ownProgram._id,
  });
  dean = await createUserAndToken({ role: 'dean', email: 'scope-dean@example.com', department: department._id });
});

function apiAs(actor, method, route) {
  return request(app)[method](route).set('Cookie', actor.cookieHeader);
}

async function createRegistrations() {
  const passwordHash = await bcrypt.hash('TestPassword123!', 10);
  return RegistrationRequest.create([ownProgram, otherProgram].map((program, index) => ({
    name: `Learner ${index}`, email: `registration-${index}@example.com`, passwordHash,
    publicTokenHash: `test-token-hash-${index}`, userType: 'student', department: department._id,
    program: program._id, studentId: `2026-00000${index + 1}`,
  })));
}

function createExam(program, { finished = true } = {}) {
  const now = Date.now();
  return MockBoardExam.create({
    name: `Exam for ${program.code}`, department: department._id, program: program._id, createdBy: dean.user._id,
    startDateTime: new Date(now + (finished ? -120_000 : 60_000)),
    endDateTime: new Date(now + (finished ? -60_000 : 120_000)),
    status: finished ? 'finished' : 'published',
  });
}

async function seedSubmittedExam(program) {
  const exam = await createExam(program);
  const { user } = await createUserAndToken({
    role: 'student', email: `student-${program.code}@example.com`, department: department._id,
    program: program._id,
  });
  await StudentExamAttempt.create({ exam: exam._id, student: user._id, status: 'submitted' });
  return exam;
}

it('lists only the chair program registrations and keeps the dean department list', async () => {
  const [own, other] = await createRegistrations();
  const url = '/api/auth/registrations';
  const chairList = await apiAs(chair, 'get', url).query({ program: String(otherProgram._id) });
  const deanList = await apiAs(dean, 'get', url);
  expect(chairList.status).toBe(200);
  expect(chairList.body.requests.map(({ _id }) => _id)).toEqual([String(own._id)]);
  expect(deanList.status).toBe(200);
  expect(deanList.body.requests.map(({ _id }) => _id).sort()).toEqual([String(own._id), String(other._id)].sort());
});

it.each(['approve', 'reject'])('allows chairs to %s only their program registrations', async (action) => {
  const [own, other] = await createRegistrations();
  const route = (doc) => `/api/auth/registrations/${doc._id}/${action}`;
  expect((await apiAs(chair, 'patch', route(other)).send({})).status).toBe(403);
  expect((await RegistrationRequest.findById(other._id)).status).toBe('pending');
  expect((await apiAs(chair, 'patch', route(own)).send({})).status).toBe(200);
  expect((await apiAs(dean, 'patch', route(other)).send({})).status).toBe(200);
});

it('scopes aggregate reads, computations and deletions to the chair program', async () => {
  const own = await seedSubmittedExam(ownProgram);
  const other = await seedSubmittedExam(otherProgram);
  const ownUrl = `/api/mock-exam-results/${own._id}`;
  const otherUrl = `/api/mock-exam-results/${other._id}`;

  expect((await apiAs(chair, 'get', otherUrl)).status).toBe(403);
  expect((await apiAs(chair, 'post', `${otherUrl}/compute`).send({})).status).toBe(403);
  expect(await MockExamResult.exists({ examId: other._id })).toBeNull();
  expect((await apiAs(dean, 'post', `${otherUrl}/compute`).send({})).status).toBe(200);
  expect((await apiAs(dean, 'get', otherUrl)).status).toBe(200);
  expect((await apiAs(chair, 'delete', otherUrl)).status).toBe(403);
  expect(await MockExamResult.exists({ examId: other._id })).not.toBeNull();
  expect((await apiAs(dean, 'delete', otherUrl)).status).toBe(200);

  expect((await apiAs(chair, 'post', `${ownUrl}/compute`).send({})).status).toBe(200);
  expect((await apiAs(chair, 'get', ownUrl)).body.result).toMatchObject({ totalTakers: 1 });
  expect((await apiAs(chair, 'delete', ownUrl)).status).toBe(200);
  expect(await MockExamResult.exists({ examId: own._id })).toBeNull();
});

it('denies a chair a cross-program question lock and keeps their existing lock', async () => {
  const [own, other] = await Question.create([ownProgram, otherProgram].map((program) => ({
    program: program._id, createdBy: dean.user._id, state: 'pending_chair',
  })));
  const lock = (question) => `/api/questions/${question._id}/lock`;
  expect((await apiAs(chair, 'patch', lock(own))).status).toBe(200);
  expect((await apiAs(dean, 'patch', lock(other))).status).toBe(200);
  const denied = await apiAs(chair, 'patch', lock(other));
  expect(denied.status).toBe(404);
  expect(denied.body).not.toHaveProperty('reviewer');
  expect(String((await Question.findById(own._id)).currentReviewer)).toBe(String(chair.user._id));
  expect(String((await Question.findById(other._id)).currentReviewer)).toBe(String(dean.user._id));
});

it('ignores a program supplied to the chair calendar and preserves the dean filter', async () => {
  const own = await createExam(ownProgram, { finished: false });
  const other = await createExam(otherProgram, { finished: false });
  const query = { programId: String(otherProgram._id), program: String(otherProgram._id) };
  const chairCalendar = await apiAs(chair, 'get', '/api/calendar/chair').query(query);
  expect(chairCalendar.status).toBe(200);
  expect(chairCalendar.body.exams.map(({ _id }) => _id)).toEqual([String(own._id)]);
  const deanCalendar = await apiAs(dean, 'get', '/api/calendar/dean').query(query);
  expect(deanCalendar.status).toBe(200);
  expect(deanCalendar.body.exams.map(({ _id }) => _id)).toEqual([String(other._id)]);
});

it('fails closed for a chair without an assigned program', async () => {
  const unassigned = await createUserAndToken({
    role: 'program_chair', email: 'unassigned-chair@example.com', department: department._id,
  });
  expect((await apiAs(unassigned, 'get', '/api/auth/registrations')).status).toBe(403);
  expect((await apiAs(unassigned, 'get', '/api/calendar/chair').query({ programId: String(ownProgram._id) })).status).toBe(403);
});
