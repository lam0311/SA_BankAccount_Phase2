import { objectSchema, uuidSchema, dateSchema } from '@src/common/http/swagger/response.schemas';

export const userResponseSchema = objectSchema({
  id: uuidSchema,
  email: { type: 'string', format: 'email', example: 'customer@example.com' },
  fullName: { type: 'string', example: 'Nguyen Van A' },
  createAt: dateSchema,
});
export const loginResponseSchema = objectSchema(
  {
    accessToken: { type: 'string', description: 'JWT dùng trong Authorization: Bearer <token>.' },
    refreshToken: { type: 'string', description: 'Refresh token dùng để cấp lại access token khi hết hạn.' },
    user: userResponseSchema,
  },
  ['accessToken', 'user'],
);
export const refreshResponseSchema = objectSchema({
  accessToken: { type: 'string', description: 'JWT access token mới dùng trong Authorization: Bearer <token>.' },
  refreshToken: { type: 'string', description: 'Refresh token mới sau khi xoay vòng (token cũ đã bị thu hồi).' },
});
export const logoutResponseSchema = objectSchema({
  loggedOut: { type: 'boolean', enum: [true], example: true },
});
