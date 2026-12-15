import { createFileRoute } from "@tanstack/react-router";
import { Copier } from "@/components/copier";

export const Route = createFileRoute("/")({ component: Copier });
