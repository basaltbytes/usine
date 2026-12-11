import { Schema, SchemaAST, SchemaGetter, Struct } from "effect";

/** The tag of the member of an open union that a client was built without. */
const UNKNOWN_TAG = "Unknown";

/** The decoded value of the unknown member of an open union. */
type UnknownValue<Common extends Schema.Struct.Fields, Key extends string> = {
  readonly [K in Key]: "Unknown";
} & { readonly tag: string } & Schema.Struct.Type<Common>;

/**
 * The member of an open union that matches every tag that the known members don't have: on the
 * wire, the tag under `Key` and the `Common` fields; decoded, `Key` is `"Unknown"` and `tag` holds
 * the tag of the wire. Fields beyond `Common` are dropped, as a known member drops the fields that
 * it doesn't declare.
 */
export interface UnknownMember<
  Common extends Schema.Struct.Fields,
  Key extends string = "_tag",
> extends Schema.Codec<
  UnknownValue<Common, Key>,
  { readonly [K in Key]: string } & Schema.Struct.Encoded<Common>,
  Schema.Struct.DecodingServices<Common>,
  Schema.Struct.EncodingServices<Common>
> {
  readonly "~type.make.in": UnknownValue<Common, Key>;
  readonly "~type.make": UnknownValue<Common, Key>;
  readonly Iso: UnknownValue<Common, Key>;
}

/** An open union: the known `Members`, then the member that matches every other tag. */
export type OpenUnion<
  Members extends ReadonlyArray<Schema.Top>,
  Common extends Schema.Struct.Fields,
  Key extends string = "_tag",
> = Schema.Union<readonly [...Members, UnknownMember<Common, Key>]>;

/** The literals that `ast`'s encoded side accepts at `key`: one literal, or a union of them. */
const tagsAt = (ast: SchemaAST.AST, key: string): ReadonlyArray<SchemaAST.LiteralValue> => {
  const literals = (type: SchemaAST.AST): ReadonlyArray<SchemaAST.LiteralValue> =>
    SchemaAST.isLiteral(type)
      ? [type.literal]
      : SchemaAST.isUnion(type)
        ? type.types.flatMap(literals)
        : [];
  const encoded = SchemaAST.toEncoded(ast);
  if (SchemaAST.isUnion(encoded)) return encoded.types.flatMap((member) => tagsAt(member, key));
  if (!SchemaAST.isObjects(encoded)) return [];
  return encoded.propertySignatures.flatMap((property) =>
    property.name === key ? literals(property.type) : [],
  );
};

/**
 * Returns a tagged union whose last member matches any other tag and keeps the fields that every
 * member shares, `common`, so that a client built at an earlier revision decodes a member that a
 * later revision adds instead of failing the whole response. An unknown member decodes to
 * `{ _tag: "Unknown", tag: "<the tag on the wire>", ...common }` and encodes back to the wire
 * shape, without the fields beyond `common`. A known tag whose fields don't decode still fails.
 *
 * `key` names the discriminator, `_tag` by default; an unknown member's `key` is `"Unknown"`.
 * Dies when a member declares no literal at `key`.
 */
export const openUnion = <
  const Members extends ReadonlyArray<Schema.Top>,
  const Common extends Schema.Struct.Fields,
  const Key extends string = "_tag",
>(
  members: Members,
  common: Common,
  options?: { readonly key?: Key },
): OpenUnion<Members, Common, Key> => {
  const key = options?.key ?? "_tag";
  const known = members.map((member) => {
    const tags = tagsAt(member.ast, key);
    if (tags.length === 0) throw new Error(`An open union's member declares no literal ${key}`);
    return tags;
  });
  const knownTags = new Set<unknown>(known.flat());
  const otherTag = Schema.String.check(
    Schema.makeFilter((tag: string) => !knownTags.has(tag), {
      expected: `a ${key} that no known member has`,
      toJsonSchema: () => ({ not: { enum: [...knownTags] } }),
    }),
  );
  // The fields are typed as any fields, so that the getters move the tag between plain records.
  const shared: Schema.Struct.Fields = common;
  const wire: Schema.Struct.Fields = { [key]: otherTag, ...shared };
  const decoded: Schema.Struct.Fields = {
    [key]: Schema.Literal(UNKNOWN_TAG),
    tag: Schema.String,
    ...Struct.map(shared, Schema.toType),
  };
  const From = Schema.Struct(wire);
  const To = Schema.Struct(decoded);
  const unknown: Schema.Top = From.pipe(
    Schema.decodeTo(To, {
      decode: SchemaGetter.transform(({ [key]: tag, ...rest }: typeof From.Type) => ({
        [key]: UNKNOWN_TAG,
        tag,
        ...rest,
      })),
      encode: SchemaGetter.transform(({ [key]: _unknown, tag, ...rest }: typeof To.Encoded) => ({
        [key]: tag,
        ...rest,
      })),
    }),
  );
  // SAFETY: `unknown` decodes the wire's `{ [key]: string, ...common }` to
  // `{ [key]: "Unknown", tag, ...common }`, which `UnknownMember` spells; the computed key hides it.
  return Schema.Union([...members, unknown as UnknownMember<Common, Key>]);
};
