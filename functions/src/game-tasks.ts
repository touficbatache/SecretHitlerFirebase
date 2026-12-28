/**
 * One Google Cloud task per game, made with the game. When it wakes up, it looks at the game and
 * either closes or archives it, or goes back to sleep until that could be needed (see checkGame).
 *
 * A move doesn't touch the task: it isn't moved or removed, so nothing has to go right during the
 * game for it to work. Google keeps the tasks, so nothing runs, nor costs anything, in between.
 */
import * as admin from "firebase-admin"
import { getFunctions } from "firebase-admin/functions"
import { onTaskDispatched, Request, TaskQueueFunction } from "firebase-functions/v2/tasks"

import { checkGame, LOBBY_MAX_IDLE_MS } from "./game-cleanup"

/** The game a task is about: its code may be another game's by the time it wakes up. */
export interface GameTask {
  code: string
  createdAt: number
}

const REGION: string = "europe-west1"

/** How long the player creating a game waits for its task to be made. */
const SCHEDULE_MAX_MS: number = 3_000

/** How a task is made. Only tests replace it. */
export const taskQueue: { add: (task: GameTask, delayMs: number) => Promise<void> } = {
  add: async (task: GameTask, delayMs: number) => {
    // The tests and the emulators have nowhere to keep tasks
    if (process.env.FIREBASE_DATABASE_EMULATOR_HOST !== undefined) return
    await getFunctions(admin.app())
      .taskQueue(`locations/${REGION}/functions/wakeGame`)
      .enqueue(task, { scheduleDelaySeconds: Math.ceil(delayMs / 1000) })
  },
}

/**
 * Makes the task of a new game. Never throws nor waits long: a game without a task is as good to
 * play, and another new game cleans it up in the end (see cleanUpOldGames).
 */
export async function scheduleGameCheck(task: GameTask): Promise<void> {
  let timer: NodeJS.Timeout | undefined
  try {
    await Promise.race([
      taskQueue.add(task, LOBBY_MAX_IDLE_MS),
      new Promise<never>((_: unknown, reject: (err: Error) => void) => {
        timer = setTimeout(
          () => reject(new Error("Making the task of a game took too long")),
          SCHEDULE_MAX_MS,
        )
      }),
    ])
  } catch (err: any) {
    console.error("Making the task of a game failed", err)
  } finally {
    clearTimeout(timer)
  }
}

/** What a task does when it wakes up. It fails if any of it does, and Google then tries again. */
export async function runGameTask({ code, createdAt }: GameTask): Promise<void> {
  const delayMs: number | undefined = await checkGame(code, createdAt)
  if (delayMs !== undefined) await taskQueue.add({ code, createdAt }, delayMs)
}

export const wakeGame: TaskQueueFunction<GameTask> = onTaskDispatched<GameTask>(
  { region: REGION, retryConfig: { maxAttempts: 5, minBackoffSeconds: 60 } },
  (request: Request<GameTask>) => runGameTask(request.data),
)
