import { RanOn } from "@usine/core/computer";
import { OperatorLogin } from "@usine/core/operator";
import { Option } from "effect";

/** Where a turn of `ada` on the instance ran. */
export const onInstance = RanOn.make({
  place: "instance",
  computer: Option.none(),
  member: OperatorLogin.make("ada"),
  signIn: Option.none(),
});
