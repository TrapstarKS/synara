import { ServiceMap } from "effect";
import type { Effect, Scope } from "effect";

export interface TodoResultReactorShape {
  readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  readonly drain: Effect.Effect<void>;
}

/** Records each delegated chat's settled reply as its to-do's result. */
export class TodoResultReactor extends ServiceMap.Service<
  TodoResultReactor,
  TodoResultReactorShape
>()("synara/todo/Services/TodoResultReactor") {}
