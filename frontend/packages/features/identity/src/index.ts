import type { FeatureSlots } from "@camera-path/slots";
import { KeyRound } from "lucide-react";
import { ChangePasswordPage } from "./ui/change-password-page";
import { ProfileControl } from "./ui/profile-control";

export const slots = {
  pages: [
    {
      path: "/change-password",
      label: "Change password",
      icon: KeyRound,
      component: ChangePasswordPage,
      showInNavigation: false,
    },
  ],
  profile: {
    account: [ProfileControl],
  },
} as const satisfies FeatureSlots;
