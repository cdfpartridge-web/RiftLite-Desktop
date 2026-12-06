import { NEW_PLAYER_COURSE_VERSION, parseNewPlayerProgress, type NewPlayerProgress } from "./newPlayerProgress.js";
import { parseQuizProgress, type NewPlayerQuizProgress } from "./newPlayerQuiz.js";

const prefix = "RIFT-LEARN-1.";
const limit = 550_000;
export interface CourseTransfer { course: NewPlayerProgress; quiz: NewPlayerQuizProgress }

export async function encodeCourseTransfer(course: NewPlayerProgress, quiz: NewPlayerQuizProgress) {
  const bytes = new TextEncoder().encode(JSON.stringify({ course, quiz }));
  if (bytes.length > limit) throw new Error("This course save is too large to transfer.");
  const compressed = new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer());
  return prefix + btoa(Array.from(compressed, byte => String.fromCharCode(byte)).join("")).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export async function decodeCourseTransfer(input: string): Promise<CourseTransfer> {
  const invalid = "That code could not be read. Copy the whole progress code and try again.";
  const code = input.trim();
  if (!code.startsWith(prefix) || code.length > 160_000 || !/^[A-Za-z0-9_-]+$/.test(code.slice(prefix.length))) throw new Error(invalid);
  let parsed;
  try {
    const bytes = Uint8Array.from(atob(code.slice(prefix.length).replaceAll("-", "+").replaceAll("_", "/")), c => c.charCodeAt(0));
    const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip")).getReader();
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    let total = 0;
    for (;;) {
      const item = await reader.read();
      if (item.done) break;
      total += item.value.byteLength;
      if (total > limit) { await reader.cancel(); throw new Error(invalid); }
      chunks.push(new Uint8Array(item.value));
    }
    parsed = JSON.parse(await new Blob(chunks).text());
  } catch { throw new Error(invalid); }
  if (parsed?.course?.version !== 1 || parsed?.quiz?.version !== 1) throw new Error(invalid);
  if (parsed.course.courseVersion !== NEW_PLAYER_COURSE_VERSION) throw new Error("These devices have different course versions. Open the same version on both devices and try again.");
  const course = parseNewPlayerProgress(JSON.stringify(parsed.course));
  const records = parsed.course.lessons;
  if (!records || typeof records !== "object" || Array.isArray(records) || Object.entries(records).some(([id, value]) => {
    const actions = (value as { actions?: unknown } | null)?.actions;
    return !Array.isArray(actions) || course.lessons[id]?.actions.length !== actions.length;
  })) throw new Error(invalid);
  return { course, quiz: parseQuizProgress(JSON.stringify(parsed.quiz)) };
}

export function combineCourseTransfer(local: CourseTransfer, incoming: CourseTransfer): CourseTransfer {
  const lessons = { ...local.course.lessons };
  for (const [id, record] of Object.entries(incoming.course.lessons)) {
    const saved = lessons[id];
    if (!saved || (!saved.completed && (record.completed || saved.actions.length < record.actions.length))) lessons[id] = record;
  }
  const course = { ...local.course, lessons, lastLessonId: incoming.course.lastLessonId ?? local.course.lastLessonId,
    readTopicIds: [...new Set([...local.course.readTopicIds, ...incoming.course.readTopicIds])],
    completedLessonIds: Object.keys(lessons).filter(id => lessons[id].completed) };
  const quiz = { ...(incoming.quiz.view === "intro" && !Object.keys(incoming.quiz.answers).length ? local.quiz : incoming.quiz),
    answers: { ...incoming.quiz.answers, ...local.quiz.answers } };
  return { course, quiz };
}
