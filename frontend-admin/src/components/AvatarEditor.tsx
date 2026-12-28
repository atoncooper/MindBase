import { App as AntApp, Avatar, Button, Space, Typography } from "antd";
import { UserOutlined } from "@ant-design/icons";

interface Props { value: string; onChange: (value: string) => void; disabled?: boolean }

export default function AvatarEditor({ value, onChange, disabled }: Props) {
  const { message } = AntApp.useApp();
  const chooseAvatar = (file?: File) => {
    if (!file) return;
    if (!["image/png", "image/jpeg"].includes(file.type) || file.size > 5 * 1024 * 1024) {
      message.error("请选择不超过 5 MB 的 PNG 或 JPEG 图片"); return;
    }
    const url = URL.createObjectURL(file);
    const image = new Image();
    image.onload = () => {
      URL.revokeObjectURL(url);
      const canvas = document.createElement("canvas");
      canvas.width = 256; canvas.height = 256;
      const context = canvas.getContext("2d");
      if (!context) { message.error("无法处理图片"); return; }
      const side = Math.min(image.naturalWidth, image.naturalHeight);
      context.drawImage(image, (image.naturalWidth - side) / 2, (image.naturalHeight - side) / 2, side, side, 0, 0, 256, 256);
      let encoded = canvas.toDataURL("image/jpeg", 0.85);
      if (encoded.length > 64 * 1024 * 4 / 3) encoded = canvas.toDataURL("image/jpeg", 0.6);
      if (encoded.length > 64 * 1024 * 4 / 3) { message.error("图片处理后仍然过大，请选择其他图片"); return; }
      onChange(encoded);
    };
    image.onerror = () => { URL.revokeObjectURL(url); message.error("无法读取图片"); };
    image.src = url;
  };
  return <Space align="center" size="large" wrap>
    <Avatar size={72} src={value || undefined} icon={<UserOutlined />} />
    <div>
      <Space wrap>
        <input aria-label="选择头像" type="file" accept="image/png,image/jpeg" disabled={disabled}
          onChange={(event) => { chooseAvatar(event.target.files?.[0]); event.target.value = ""; }} />
        {value && <Button disabled={disabled} onClick={() => onChange("")}>移除头像</Button>}
      </Space>
      <div><Typography.Text type="secondary">PNG 或 JPEG，不超过 5 MB；保存前自动裁剪压缩。</Typography.Text></div>
    </div>
  </Space>;
}
