"use client";
import {
  useMutation,
  type MutateOptions,
  type MutationFunctionContext,
  type UseMutationOptions,
  type UseMutationResult,
} from "@tanstack/react-query";
import { useSceneWriteGuard } from "./use-scene-write-guard";

export class SceneWriteRetiredError extends Error {
  constructor() {
    super(
      "This action is no longer available. Exit scene review and try again.",
    );
  }
}

export type SceneWriteAttempt<T> = {
  input: T;
  allowed: () => boolean;
  started?: boolean;
};

/** Fence project writes; a multi-request mutation must recheck after each await. */
export function useSceneWriteMutation<
  Data,
  Variables = void,
  Context = unknown,
>(
  options: Omit<
    UseMutationOptions<Data, Error, Variables, Context>,
    "mutationFn"
  > & {
    writeScope?: "trajectory";
    mutationFn: (
      input: Variables,
      context: MutationFunctionContext,
      assertAllowed: () => void,
    ) => Promise<Data>;
  },
): UseMutationResult<Data, Error, Variables, Context> {
  const { writeScope, onMutate, ...mutationOptions } = options;
  const allowed = useSceneWriteGuard(writeScope);
  const mutation = useMutation<
    Data,
    Error,
    SceneWriteAttempt<Variables>,
    Context
  >({
    ...mutationOptions,
    retry: false,
    mutationFn: (attempt, context) => {
      // TanStack may start later (microtask, async onMutate or a paused queue).
      // Read the original attempt's guard, never a new observer's closure.
      function assertAllowed() {
        if (!attempt.allowed()) throw new SceneWriteRetiredError();
      }
      assertAllowed();
      attempt.started = true;
      return options.mutationFn(attempt.input, context, assertAllowed);
    },
    onMutate:
      onMutate &&
      ((attempt, context) => {
        if (!attempt.allowed()) throw new SceneWriteRetiredError();
        return onMutate(attempt.input, context);
      }),
    onSuccess: (data, { input }, result, context) =>
      options.onSuccess?.(data, input, result, context),
    onError: (error, { input, started }, result, context) => {
      if (started || !(error instanceof SceneWriteRetiredError))
        return options.onError?.(error, input, result, context);
    },
    onSettled: (data, error, { input, started }, result, context) => {
      // If onMutate allocated anything, let the existing owner release it.
      if (
        started ||
        result !== undefined ||
        !(error instanceof SceneWriteRetiredError)
      )
        return options.onSettled?.(data, error, input, result, context);
    },
  });
  function unwrap(
    callbacks?: MutateOptions<Data, Error, Variables, Context>,
  ): MutateOptions<Data, Error, SceneWriteAttempt<Variables>, Context> {
    return {
      onSuccess: (data, { input }, result, context) =>
        callbacks?.onSuccess?.(data, input, result, context),
      onError: (error, { input }, result, context) =>
        callbacks?.onError?.(error, input, result, context),
      onSettled: (data, error, { input }, result, context) =>
        callbacks?.onSettled?.(data, error, input, result, context),
    };
  }
  return {
    ...mutation,
    variables: mutation.variables?.input,
    mutate: (input, callbacks) =>
      mutation.mutate(
        { input: input as Variables, allowed },
        unwrap(callbacks),
      ),
    mutateAsync: (input, callbacks) =>
      mutation.mutateAsync(
        { input: input as Variables, allowed },
        unwrap(callbacks),
      ),
  } as UseMutationResult<Data, Error, Variables, Context>;
}
