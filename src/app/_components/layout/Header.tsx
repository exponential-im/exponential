import { auth } from "~/server/auth";
import { SignedOutHeader } from "./SignedOutHeader";

export default async function Header() {
  const session = await auth();

  if (session?.user) {
    return null;
  }

  return <SignedOutHeader />;
}
