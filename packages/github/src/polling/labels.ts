import { type Brand, Schema } from "effect";
import { RepositoryLabel } from "@usine/core/label";
import { EntityTag } from "./detection.ts";

export { RepositoryLabel, RepositoryLabelColor, RepositoryLabelName } from "@usine/core/label";

const uniqueLabelNames = Schema.makeFilter<ReadonlyArray<RepositoryLabel>>(
  (labels) => new Set(labels.map(({ name }) => name)).size === labels.length,
  { message: "Expected unique label names" },
);

/** A complete label catalog with the ETag of its canonical REST URL. */
export class RepositoryLabelCatalog extends Schema.Class<
  RepositoryLabelCatalog,
  Brand.Brand<"@usine/github/polling/labels/RepositoryLabelCatalog">
>("@usine/github/RepositoryLabelCatalog")({
  /** The validator for the canonical first-page URL; `None` requires an unconditional catalog read. */
  entityTag: Schema.OptionFromNullOr(EntityTag),
  /** Every repository label from all pages, with unique case-preserved names. */
  labels: Schema.Array(RepositoryLabel).check(uniqueLabelNames),
}) {}

/** The result when GitHub confirms that the catalog with this ETag hasn't changed. */
export class RepositoryLabelsNotModified extends Schema.TaggedClass<
  RepositoryLabelsNotModified,
  Brand.Brand<"@usine/github/polling/labels/RepositoryLabelsNotModified">
>("@usine/github/RepositoryLabelsNotModified")("RepositoryLabelsNotModified", {}) {}

/** A complete label catalog, or confirmation that the cached catalog is unchanged. */
export const RepositoryLabelDetection = Schema.Union([
  RepositoryLabelCatalog,
  RepositoryLabelsNotModified,
]);
export type RepositoryLabelDetection = typeof RepositoryLabelDetection.Type;
