export interface TgUser {
  id: number
  first_name?: string
  username?: string
}

export interface TgChat {
  id: number
  type: 'private' | 'group' | 'supergroup' | 'channel'
}

export interface TgMessage {
  message_id: number
  from?: TgUser
  chat: TgChat
  text?: string
}

export interface TgCallbackQuery {
  id: string
  from: TgUser
  message?: TgMessage
  data?: string
}

export interface TgUpdate {
  update_id: number
  message?: TgMessage
  callback_query?: TgCallbackQuery
}

export interface InlineButton {
  text: string
  callback_data?: string
  web_app?: { url: string }
}

export type InlineKeyboard = InlineButton[][]
