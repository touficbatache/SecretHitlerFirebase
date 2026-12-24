import { randomInt } from "crypto"

import { Response } from "express"

export function handleSuccess(res: Response, body?: any) {
  if (body != null) {
    return res.status(200).send(body)
  } else {
    return res.status(204).send()
  }
}

export function handleCreated(res: Response, body: any) {
  return res.status(201).send(body)
}

///////////////////////////////

/**
 * A random number in [0, 1), like Math.random, but one that can't be predicted: Math.random's next
 * values can be worked out from earlier ones, such as the digits of the game codes. For anything a
 * player must not guess: roles, policies, codes.
 */
export function secureRandom(): number {
  const steps: number = 2 ** 32
  return randomInt(steps) / steps
}

export function sleep(ms: number): Promise<void> {
  return new Promise<void>((resolve: () => void) => setTimeout(resolve, ms))
}
