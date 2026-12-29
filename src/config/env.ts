import dotenv from "dotenv";
import { z } from "zod";

dotenv.config();

const envSchema = z.object({
  DATABASE_URL: z.string().min(1, "DATABASE_URL es obligatoria"),
  JWT_SECRET: z.string().min(1, "JWT_SECRET es obligatoria"),
  // Documentos de clientes en Cloudinary. Opcionales para que el servidor
  // arranque sin ellas; solo los endpoints de documentos las exigen.
  CLOUDINARY_CLOUD_NAME: z.string().min(1).optional(),
  CLOUDINARY_API_KEY: z.string().min(1).optional(),
  CLOUDINARY_API_SECRET: z.string().min(1).optional(),
  // Cloudflare R2 (donde se guarda todo lo nuevo). R2_ENDPOINT es la "S3 API" del bucket, como la muestra Cloudflare;
  // R2_BUCKET solo hace falta si el endpoint no trae el bucket al final.
  R2_ENDPOINT: z.string().url().optional(),
  R2_BUCKET: z.string().min(1).optional(),
  R2_ACCESS_KEY_ID: z.string().min(1).optional(),
  R2_SECRET_ACCESS_KEY: z.string().min(1).optional(),
  // La asistente de los dueños (services/assistant). Todo opcional y sin mínimo: sin clave, o con la variable vacía,
  // el servidor arranca igual y ella solo saluda. La clave es propia: no se mezcla con la de la IA de WhatsApp.
  ASSISTANT_ANTHROPIC_API_KEY: z.string().optional(),
  ASSISTANT_USER_IDS: z.string().optional(),
  ASSISTANT_MODEL: z.string().optional(),
  ASSISTANT_DAILY_LIMIT: z.string().optional(),
  ASSISTANT_GRATIS: z.string().optional(),
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  const faltantes = parsed.error.issues.map((i) => `  - ${i.path.join(".")}: ${i.message}`).join("\n");
  console.error(
    `>> Variables de entorno inválidas o faltantes:\n${faltantes}\n` +
      `   En local: revisar .env. En Railway: agregarlas en el panel de Variables y redeploy.`
  );
  process.exit(1);
}

export const env = parsed.data;
