import type { FeatureSlots } from "@camera-path/slots";
import { KeyRound } from "lucide-react";
import { PasswordRecoveryPage } from "./ui/password-recovery-page";
import { ProfileControl } from "./ui/profile-control";

export const slots = {
  pages: [
    {
      path: "/password-recovery",
      label: "Set or reset your password",
      icon: KeyRound,
      component: PasswordRecoveryPage,
      showInNavigation: false,
    },
  ],
  profile: {
    account: [ProfileControl],
  },
} as const satisfies FeatureSlots;
