import { type ContainerImage, ImageDigest, type WorkerName } from "@usine/core/worker";
import { Array as Arr, Duration, Effect, Option, Result, Schema } from "effect";
import { WorkerCapabilityError } from "../executor.ts";
import type { RemoteCommands } from "../remote/commands.ts";
import type { ContainerRuntime } from "../remote/runtime.ts";
import type { SshMachine } from "./model.ts";

const imageGap = (worker: WorkerName, message: string, detail: string) =>
  WorkerCapabilityError.make({
    worker,
    capability: "container",
    message,
    cause: new Error(detail),
  });

/** The attempt image on a machine. */
export interface LocalImage {
  /** The image ID, as the runtime prints it. */
  readonly id: string;
  /**
   * The digest of the manifest that the reference names in the registry, or the image ID if no
   * registry gave the image, or the runtime doesn't tell which of several manifests it is.
   */
  readonly digest: ImageDigest;
}

/**
 * Returns whether a registry can move `image` to another build: `image` has no digest, and it has
 * no tag or a tag without a digit, such as `latest` or `desktop`. A tag with a digit names one
 * build, as a version or a content digest does.
 */
export const isMovingImage = (image: ContainerImage): boolean => {
  if (image.includes("@")) return false;
  const [, tag] = image.slice(image.lastIndexOf("/") + 1).split(":");
  return tag === undefined || !/\d/u.test(tag);
};

/**
 * Prints the image ID, and then each `repository@digest` that a registry gave the image. Podman
 * also prints the digest of the manifest that it pulled last, which Docker's inspect doesn't have.
 */
const LOCAL_IMAGE_FORMAT = {
  docker: "{{.Id}}{{range .RepoDigests}} {{.}}{{end}}",
  podman: "{{.Id}} {{.Digest}}{{range .RepoDigests}} {{.}}{{end}}",
} as const satisfies Record<ContainerRuntime, string>;

/**
 * The `pull` arguments before the image. Docker prints the digest that the tag names only without
 * `--quiet`, and `image inspect` can list several for one image.
 */
const PULL_ARGS = {
  docker: ["pull"],
  podman: ["pull", "--quiet"],
} as const satisfies Record<ContainerRuntime, ReadonlyArray<string>>;

const decodeImageDigest = Schema.decodeUnknownOption(ImageDigest);

/** Returns the digest that `docker pull` printed, or `None` for Podman, which prints none. */
const pulledDigest = (stdout: string): Option.Option<ImageDigest> =>
  decodeImageDigest(/^Digest: (\S+)\s*$/mu.exec(stdout)?.[1]);

const idDigest = (id: string): string => `sha256:${withoutAlgorithm(id)}`;

/**
 * Parses the output of `LOCAL_IMAGE_FORMAT` for `image`. Returns `None` if it has no image ID. If
 * the repository has several digests for the image, the digest in `image`, `pulled`, the one that
 * Podman selected, and `known` take precedence in this order.
 */
const localImageFromOutput = (
  output: string,
  image: ContainerImage,
  pulled: Option.Option<ImageDigest>,
  known: Option.Option<ImageDigest>,
): Option.Option<LocalImage> => {
  const [id = "", ...rest] = output.trim().split(/\s+/u);
  const repository = familiarRepository(imageRepository(image));
  const published = rest.flatMap((reference) =>
    reference.includes("@") && familiarRepository(imageRepository(reference)) === repository
      ? [reference.slice(reference.indexOf("@") + 1)]
      : [],
  );
  const [, pinned] = image.split("@");
  const preferred = [
    ...Option.toArray(pulled),
    ...rest.filter((word) => !word.includes("@")),
    ...Option.toArray(known),
  ].filter((digest) => published.includes(digest));
  return Arr.findFirst(
    [pinned, ...preferred, ...(published.length === 1 ? published : []), idDigest(id)],
    (digest) => decodeImageDigest(digest),
  ).pipe(Option.map((digest) => ({ id, digest })));
};

/** Returns `image` on the machine, or `None` if the machine doesn't have it. */
const inspectAttemptImage = Effect.fn("SshExecutor.inspectAttemptImage")(function* (
  commands: RemoteCommands,
  machine: SshMachine,
  image: ContainerImage,
  runtime: ContainerRuntime,
  operation: "preflight" | "prepare",
  pulled: Option.Option<ImageDigest>,
  known: Option.Option<ImageDigest>,
) {
  const worker = machine.address.name;
  const fields = { worker, host: machine.shell.destination, image, runtime };
  yield* Effect.annotateCurrentSpan(fields);
  const [duration, result] = yield* commands
    .inspect(operation, machine.shell, runtime, [
      "image",
      "inspect",
      "--format",
      LOCAL_IMAGE_FORMAT[runtime],
      image,
    ])
    .pipe(Effect.timed);
  const absent =
    runtime === "podman"
      ? result.exitCode === 125 && result.stderr.trim().endsWith(": image not known")
      : result.exitCode === 1;
  if (result.exitCode !== 0 && !absent)
    return yield* imageGap(
      worker,
      `Can't inspect the attempt image ${image}`,
      result.stderr.trim(),
    );
  const present = result.exitCode === 0;
  const local = present
    ? localImageFromOutput(result.stdout, image, pulled, known)
    : Option.none<LocalImage>();
  if (present && Option.isNone(local))
    return yield* imageGap(
      worker,
      `Can't inspect the attempt image ${image}`,
      "Image inspect returned no ID",
    );
  yield* Effect.logInfo("Inspected the attempt image", {
    ...fields,
    status: present ? "present" : "absent",
    durationMillis: Duration.toMillis(duration),
  });
  return local;
});

/**
 * Checks the attempt image without pulling it, for a `defer` preflight. Returns `image` if the
 * machine has it. Otherwise checks with a manifest request that the registry has it, so that a
 * `pull` preflight can download it, and returns `None`. `known` is the digest that the image had
 * before, if any.
 */
export const findAttemptImage = Effect.fn("SshExecutor.findAttemptImage")(function* (
  commands: RemoteCommands,
  machine: SshMachine,
  image: ContainerImage,
  runtime: ContainerRuntime,
  known: Option.Option<ImageDigest>,
) {
  const worker = machine.address.name;
  const fields = { worker, host: machine.shell.destination, image, runtime };
  yield* Effect.annotateCurrentSpan(fields);
  const local = yield* inspectAttemptImage(
    commands,
    machine,
    image,
    runtime,
    "preflight",
    Option.none(),
    known,
  );
  if (Option.isSome(local)) {
    yield* Effect.logInfo(
      "Checking the attempt image that the worker has, without pulling it",
      fields,
    );
    return local;
  }
  const [duration, manifest] = yield* commands
    .inspect("preflight", machine.shell, runtime, ["manifest", "inspect", image])
    .pipe(Effect.timed);
  const manifestFields = {
    ...fields,
    durationMillis: Duration.toMillis(duration),
    exitCode: manifest.exitCode,
  };
  if (manifest.exitCode !== 0) {
    yield* Effect.logWarning("The registry has no attempt image that the worker can pull", {
      ...manifestFields,
      stderr: manifest.stderr.trim().slice(0, 1000),
    });
    return yield* imageGap(
      worker,
      `SSH worker "${worker}" doesn't have the attempt image ${image}, and can't find it in the registry`,
      manifest.stderr.trim() || `${runtime} manifest inspect exited with code ${manifest.exitCode}`,
    );
  }
  yield* Effect.logInfo(
    "The worker doesn't have the attempt image, and the registry has it; a pull preflight downloads it",
    manifestFields,
  );
  return local;
});

/**
 * Pulls the attempt image if the machine doesn't have it, or whatever the machine has with `pull`
 * `always`, and returns the image that containers then start from. If the pull fails, or its
 * connection ends, the image that the machine has stays in use. An Attempt's pull has no time limit
 * of its own.
 */
export const prepareAttemptImage = Effect.fn("SshExecutor.prepareAttemptImage")(function* (
  commands: RemoteCommands,
  machine: SshMachine,
  image: ContainerImage,
  runtime: ContainerRuntime,
  operation: "preflight" | "prepare",
  {
    pull,
    known,
    keep,
  }: {
    readonly pull: "always" | "if-absent";
    /** The digest that the image had before, if any. */
    readonly known: Option.Option<ImageDigest>;
    /** The ID of the image that the machine's containers start from, which the cleanup keeps. */
    readonly keep: Option.Option<string>;
  },
) {
  const worker = machine.address.name;
  const fields = { worker, host: machine.shell.destination, image, runtime };
  yield* Effect.annotateCurrentSpan({ ...fields, pull });
  const gap = (message: string, detail: string) => imageGap(worker, message, detail);
  const inspect = (pulled = Option.none<ImageDigest>()) =>
    inspectAttemptImage(commands, machine, image, runtime, operation, pulled, known);
  const before = yield* inspect();
  if (pull === "if-absent" && Option.isSome(before)) {
    yield* Effect.logInfo("Not pulling the attempt image", {
      ...fields,
      reason: "The worker has the image, and only a missing one is pulled now",
    });
    return before.value;
  }
  if (Option.isNone(before)) {
    if (
      machine.address.machine._tag === "Provisioned" &&
      machine.address.machine.provisioner.provider === "boat"
    )
      yield* Effect.logInfo(
        "The attempt image is absent on the Boat machine; downloading it",
        fields,
      );
    else
      yield* Effect.logWarning(
        Option.isSome(machine.provisioned)
          ? "The worker snapshot lacks the attempt image; downloading it. Rebuild the snapshot with this image."
          : "The attempt image is absent on the worker; downloading it",
        fields,
      );
  }
  for (let attempt = 1; ; attempt++) {
    yield* Effect.logInfo("Pulling the attempt image", { ...fields, attempt });
    const [duration, pulled] = yield* commands
      .inspect(
        operation,
        machine.shell,
        runtime,
        [...PULL_ARGS[runtime], image],
        operation === "prepare" ? "none" : "default",
      )
      .pipe(Effect.result, Effect.timed);
    const pullFields = {
      ...fields,
      attempt,
      durationMillis: Duration.toMillis(duration),
      ...(Result.isSuccess(pulled) && { exitCode: pulled.success.exitCode }),
    };
    if (Result.isFailure(pulled) || pulled.success.exitCode !== 0) {
      const message = Result.isFailure(pulled)
        ? pulled.failure.message
        : pulled.success.stderr.trim();
      yield* Effect.logWarning("Attempt image pull failed", {
        ...pullFields,
        [Result.isFailure(pulled) ? "message" : "stderr"]: message.slice(0, 1000),
      });
      const local = yield* inspect();
      if (Option.isNone(local)) {
        if (Result.isFailure(pulled)) return yield* pulled.failure;
        if (attempt < 3) {
          const delayMillis = attempt === 1 ? 5000 : 15000;
          yield* Effect.logInfo("Retrying the attempt image pull", {
            ...fields,
            nextAttempt: attempt + 1,
            delayMillis,
          });
          yield* Effect.sleep(delayMillis);
          continue;
        }
        return yield* gap(
          `SSH worker "${worker}" can't pull the attempt image ${image}`,
          message || `${runtime} pull exited with code ${pulled.success.exitCode}`,
        );
      }
      yield* Effect.logWarning(
        "SSH Worker could not pull the Attempt image; its Attempts use the image already on the machine",
        { ...fields, message },
      );
      return local.value;
    }
    const after = yield* inspect(pulledDigest(pulled.success.stdout));
    if (Option.isNone(after))
      return yield* gap(
        `Can't inspect the pulled attempt image ${image}`,
        "Image is absent after pull",
      );
    const downloaded = Option.isNone(before) || before.value.id !== after.value.id;
    yield* Effect.logInfo("Pulled the attempt image", { ...pullFields, downloaded });
    // Two manifests can have one image ID, so the digest can change without a new image. An image
    // ID as the earlier digest means that its manifest wasn't known.
    if (
      Option.isSome(before) &&
      before.value.digest !== after.value.digest &&
      (downloaded || before.value.digest !== idDigest(before.value.id))
    )
      yield* Effect.logInfo("The pull changed the worker's attempt image", {
        ...fields,
        previousDigest: before.value.digest,
        digest: after.value.digest,
      });
    // Each attempt can pull, and an unchanged image left nothing to remove.
    if (downloaded || operation === "preflight")
      yield* removeOldWorkerImages(
        commands,
        machine,
        image,
        after.value.id,
        Option.map(before, ({ id }) => id),
        keep,
        runtime,
        operation,
      );
    else
      yield* Effect.logInfo("Not looking for older worker images", {
        ...fields,
        reason: "The pull before the attempt didn't change the image",
      });
    return after.value;
  }
});

/** A script that prints the image ID of each container of the runtime `$1`, one per line. */
const CONTAINER_IMAGES_SCRIPT = String.raw`
set -eu
ids=$("$1" ps --all --quiet --no-trunc)
[ -z "$ids" ] || exec "$1" container inspect --format '{{.Image}}' $ids
`.trim();

/**
 * Removes the images of the repository of `image` other than the current one, `currentId`, the
 * newest of the others, which a rollback uses, `keep`, and those that a container uses. Logs what it
 * removes and any failure without failing: the free disk space check decides whether Attempts
 * start.
 */
const removeOldWorkerImages = Effect.fn("SshExecutor.removeOldWorkerImages")(
  function* (
    commands: RemoteCommands,
    machine: SshMachine,
    image: ContainerImage,
    currentId: string,
    before: Option.Option<string>,
    keep: Option.Option<string>,
    runtime: ContainerRuntime,
    operation: "preflight" | "prepare",
  ) {
    const fields = {
      worker: machine.address.name,
      host: machine.shell.destination,
      image,
      runtime,
    };
    yield* Effect.annotateCurrentSpan(fields);
    const repository = imageRepository(image);
    const listed = yield* commands.run(operation, machine.shell, runtime, [
      "image",
      "ls",
      "--all",
      "--no-trunc",
      "--format",
      "{{.ID}} {{.Repository}} {{.Tag}} {{.CreatedAt}}",
    ]);
    const images = workerImagesFromList(listed, repository, before);
    if (Option.isNone(images)) {
      yield* Effect.logWarning(
        "Kept the older worker images: the runtime listed an image without a readable creation time",
        { ...fields, listed: listed.trim().slice(0, 1000) },
      );
      return;
    }
    const current = images.value.find(({ id }) => id === withoutAlgorithm(currentId));
    const retainedRepository =
      current !== undefined && Option.isSome(current.reference)
        ? imageRepository(current.reference.value)
        : repository;
    const retained: Array<WorkerImage> = [];
    for (const entry of images.value) {
      if (
        Option.isSome(entry.reference) ||
        Option.isNone(before) ||
        entry.id !== withoutAlgorithm(before.value)
      ) {
        retained.push(entry);
        continue;
      }
      const reference = `${retainedRepository}:usine-retained-${entry.id}`;
      yield* commands.run(operation, machine.shell, runtime, ["image", "tag", entry.id, reference]);
      retained.push({ ...entry, reference: Option.some(reference) });
      yield* Effect.logInfo("Tagged an untagged worker image for later cleanup", {
        ...fields,
        id: entry.id,
        reference,
      });
    }
    const used = yield* commands.run(operation, machine.shell, "sh", [
      "-c",
      CONTAINER_IMAGES_SCRIPT,
      "sh",
      runtime,
    ]);
    const selection = oldWorkerImages(
      retained,
      currentId,
      new Set([
        ...used
          .split("\n")
          .map((id) => id.trim())
          .filter((id) => id.length > 0),
        ...Option.toArray(keep),
      ]),
    );
    const selectionFields = {
      ...fields,
      images: images.value.length,
      previous: Option.getOrElse(selection.previous, () => "none"),
      inUse: selection.inUse.join(","),
    };
    if (selection.remove.length === 0) {
      yield* Effect.logInfo("No older worker image to remove", selectionFields);
      return;
    }
    const removed = yield* commands.inspect(operation, machine.shell, runtime, [
      "image",
      "rm",
      ...selection.remove,
    ]);
    if (removed.exitCode !== 0) {
      yield* Effect.logWarning("Could not remove some older worker images", {
        ...selectionFields,
        removed: selection.remove.join(","),
        exitCode: removed.exitCode,
        stderr: removed.stderr.trim().slice(0, 1000),
      });
      return;
    }
    yield* Effect.logInfo("Removed older worker images", {
      ...selectionFields,
      removed: selection.remove.join(","),
    });
  },
  (effect, _commands, machine, image) =>
    effect.pipe(
      Effect.tapError((error) =>
        Effect.logWarning("Could not remove older worker images", {
          worker: machine.address.name,
          image,
          message: error.message,
        }),
      ),
      Effect.ignore,
    ),
);

/** Returns the repository of `image`, without its tag or digest. */
export const imageRepository = (image: string): string => {
  const [name = image] = image.split("@");
  const colon = name.lastIndexOf(":");
  return colon > name.lastIndexOf("/") ? name.slice(0, colon) : name;
};

/** An image of the worker image's repository on a machine, as the runtime lists it. */
export interface WorkerImage {
  /** The image ID, without the `sha256:` prefix. */
  readonly id: string;
  /** The `repository:tag` that names it, or `None` for an untagged image. */
  readonly reference: Option.Option<string>;
  /** When the image was built, in milliseconds since the epoch. */
  readonly createdAt: number;
}

const withoutAlgorithm = (id: string): string => id.trim().replace(/^sha256:/u, "");

const familiarRepository = (repository: string): string => {
  const name = repository.replace(/^(?:docker\.io|index\.docker\.io)\//u, "");
  return name.startsWith("library/") ? name.slice("library/".length) : name;
};

/** Matches Go's `time.Time` string, such as `2026-11-12 10:00:00 +0000 UTC`, and RFC 3339. */
const CREATED_AT =
  /^(?<date>\d{4}-\d{2}-\d{2})[ T](?<time>\d{2}:\d{2}:\d{2})(?:\.\d+)?\s*(?<offset>Z|[+-]\d{2}:?\d{2})/u;

const createdAtMillis = (text: string): Option.Option<number> => {
  const groups = CREATED_AT.exec(text.trim())?.groups;
  if (groups?.date === undefined || groups.time === undefined || groups.offset === undefined)
    return Option.none();
  const offset =
    groups.offset === "Z" || groups.offset.includes(":")
      ? groups.offset
      : `${groups.offset.slice(0, 3)}:${groups.offset.slice(3)}`;
  const millis = Date.parse(`${groups.date}T${groups.time}${offset}`);
  return Number.isNaN(millis) ? Option.none() : Option.some(millis);
};

/**
 * Parses the lines `<ID> <repository> <tag> <created at>` of an image listing and keeps the
 * images of `repository` and the untagged image replaced by the pull. Returns `None` if a
 * creation time can't be read.
 */
export const workerImagesFromList = (
  output: string,
  repository: string,
  before: Option.Option<string> = Option.none(),
): Option.Option<ReadonlyArray<WorkerImage>> => {
  const images: Array<WorkerImage> = [];
  for (const line of output.split("\n")) {
    const [id = "", name = "", tag = "", ...created] = line.trim().split(/\s+/u);
    const replaced =
      name === "<none>" &&
      Option.isSome(before) &&
      withoutAlgorithm(id) === withoutAlgorithm(before.value);
    if (id === "" || (!replaced && familiarRepository(name) !== familiarRepository(repository)))
      continue;
    const createdAt = createdAtMillis(created.join(" "));
    if (Option.isNone(createdAt)) return Option.none();
    images.push({
      id: withoutAlgorithm(id),
      reference: tag === "" || tag === "<none>" ? Option.none() : Option.some(`${name}:${tag}`),
      createdAt: createdAt.value,
    });
  }
  return Option.some(images);
};

/** The older worker images on a machine and which of them stay. */
export interface OldWorkerImages {
  /** The newest image other than the current one, which stays for a rollback. */
  readonly previous: Option.Option<string>;
  /** The older images that stay because a container uses them. */
  readonly inUse: ReadonlyArray<string>;
  /** The references, or the IDs of untagged images, to remove. */
  readonly remove: ReadonlyArray<string>;
}

/**
 * Selects the images to remove: every image but the current one (`currentId`), the newest of the
 * others, and those whose ID `used` contains.
 */
export const oldWorkerImages = (
  images: ReadonlyArray<WorkerImage>,
  currentId: string,
  used: ReadonlySet<string>,
): OldWorkerImages => {
  const current = withoutAlgorithm(currentId);
  const inUse = new Set([...used].map(withoutAlgorithm));
  const byId = new Map<string, { createdAt: number; references: Array<string> }>();
  for (const { id, reference, createdAt } of images) {
    if (id === current) continue;
    const entry = byId.get(id) ?? { createdAt, references: [] };
    if (Option.isSome(reference)) entry.references.push(reference.value);
    byId.set(id, entry);
  }
  const older = [...byId].sort(([, a], [, b]) => b.createdAt - a.createdAt);
  const [newest, ...rest] = older;
  return {
    previous: Option.map(Option.fromUndefinedOr(newest), ([id]) => id),
    inUse: rest.flatMap(([id]) => (inUse.has(id) ? [id] : [])),
    remove: rest.flatMap(([id, { references }]) =>
      inUse.has(id) ? [] : references.length > 0 ? references : [id],
    ),
  };
};
