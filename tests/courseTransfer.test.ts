import { describe, expect, it } from "vitest";
import { applyTutorialAction, createLessonState, getTutorialStep } from "../src/shared/newPlayerTutorial";
import { initialNewPlayerProgress, saveLessonProgress } from "../src/shared/newPlayerProgress";
import { initialQuizProgress } from "../src/shared/newPlayerQuiz";
import { combineCourseTransfer, decodeCourseTransfer, encodeCourseTransfer } from "../src/shared/newPlayerTransfer";

function checkpoint(id: string, moves: number) {
  let state = createLessonState(id);
  for (let i = 0; i < moves && !state.completed; i++) state = applyTutorialAction(state, getTutorialStep(state)!.expectedAction);
  return saveLessonProgress(initialNewPlayerProgress(), state);
}
describe("course handoff", () => {
  it("transfers the same saved actions and read topics between devices", async () => {
    const course = {...checkpoint("opening-hand", 3), readTopicIds:["riftbound"]};
    const quiz = initialQuizProgress();
    const code = await encodeCourseTransfer(course, quiz);
    expect(code).toMatch(/^RIFT-LEARN-1\.[a-zA-Z0-9_-]+$/);
    const restored = await decodeCourseTransfer(code);
    expect(restored).toEqual({course,quiz});
    expect(await decodeCourseTransfer(" "+code+"\n")).toEqual(restored);
  });
  it("preserves a further checkpoint on the destination and completed lessons from the source", () => {
    const local = {course:checkpoint("opening-hand",5),quiz:initialQuizProgress()};
    const incoming = {course:checkpoint("opening-hand",2),quiz:initialQuizProgress()};
    Object.assign(incoming.course.lessons,checkpoint("read-a-card",150).lessons);
    const result = combineCourseTransfer(local,incoming);
    expect(result.course.lessons["opening-hand"]).toEqual(local.course.lessons["opening-hand"]);
    expect(result.course.completedLessonIds).toContain("read-a-card");
  });
  it("rejects truncated, foreign and incompatible codes before changing a save", async () => {
    const original = {course:checkpoint("opening-hand",2),quiz:initialQuizProgress()};
    const code = await encodeCourseTransfer(original.course,original.quiz);
    await expect(decodeCourseTransfer(code.slice(0,-9))).rejects.toThrow();
    await expect(decodeCourseTransfer("not a code")).rejects.toThrow();
    const future = await encodeCourseTransfer({...original.course,courseVersion:99 as 14}, original.quiz);
    await expect(decodeCourseTransfer(future)).rejects.toThrow("different course versions");
  });
});
