// The Vite fixture has no Next router. Leave the host's route/selection owner
// mounted, but never navigate away from the fixture's single document.
export const useParams = () => ({});
export const usePathname = () => location.pathname;
export const useRouter = () => ({ push: () => {} });
