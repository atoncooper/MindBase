package model

import "time"

// Showcase visual keys allowed by the CMS contract (each maps to a frontend
// illustration). Kept in the model layer so service validation and tests share
// one source of truth.
var ShowcaseVisualKeys = []string{"chat", "pipeline", "mindmap", "quiz", "cloud", "graph"}

// Showcase tone values (alternating section background).
var ShowcaseTones = []string{"light", "gray"}

// ShowcaseItem is one landing-page showcase section managed from the admin
// console and served publicly by GET /api/showcase/public
// (table admin_showcase_item).
//
// Bullets are stored as a JSON array of strings (bullets_json) and exposed as a
// real JSON array on the wire. Title may contain newline line breaks — the
// frontend renders each line separately.
type ShowcaseItem struct {
	ID          int64      `gorm:"column:id;primaryKey;autoIncrement"`
	Key         string     `gorm:"column:key;type:varchar(64);not null;uniqueIndex:uq_admin_showcase_key"`
	Eyebrow     string     `gorm:"column:eyebrow;type:varchar(64);not null;default:''"`
	Title       string     `gorm:"column:title;type:varchar(255);not null"`
	Description string     `gorm:"column:description;type:varchar(1000);not null;default:''"`
	BulletsJSON string     `gorm:"column:bullets_json;type:text"`
	VisualKey   string     `gorm:"column:visual_key;type:varchar(32);not null;default:chat"`
	CTALabel    string     `gorm:"column:cta_label;type:varchar(64);not null;default:''"`
	CTAHref     string     `gorm:"column:cta_href;type:varchar(255);not null;default:''"`
	Tone        string     `gorm:"column:tone;type:varchar(8);not null;default:light"`
	Flip        bool       `gorm:"column:flip;not null;default:false"`
	SortOrder   int        `gorm:"column:sort_order;not null;default:0;index:ix_admin_showcase_sort"`
	Enabled     bool       `gorm:"column:enabled;not null"`
	CreatedAt   *time.Time `gorm:"column:created_at"`
	UpdatedAt   *time.Time `gorm:"column:updated_at"`
}

func (ShowcaseItem) TableName() string { return "admin_showcase_item" }

// DefaultShowcaseItems is the six-section landing catalog seeded on first
// migration when admin_showcase_item is empty. Copy mirrors the current landing
// page (智能问答 / 知识库构建 / 整理与组织 / 练习与回顾 / 云端文档 / 知识图谱);
// tone and flip alternate so the page keeps its rhythm.
func DefaultShowcaseItems(now time.Time) []ShowcaseItem {
	created, updated := now, now
	return []ShowcaseItem{
		{
			Key:         "chat",
			Eyebrow:     "智能问答",
			Title:       "问你的收藏夹，像问一位\n看过所有视频的朋友",
			Description: "MindBase 把视频转写成文本并建立语义索引。直接提问，回答流式生成、思考过程透明，每一条都有出处。",
			BulletsJSON: `["深度思考与检索步骤可展开查看","回答附引用来源，一键跳转原视频时间点","自动聚合多个视频，给出综合答案"]`,
			VisualKey:   "chat",
			CTALabel:    "开始提问",
			CTAHref:     "/chat",
			Tone:        "light",
			Flip:        false,
			SortOrder:   1,
			Enabled:     true,
			CreatedAt:   &created,
			UpdatedAt:   &updated,
		},
		{
			Key:         "pipeline",
			Eyebrow:     "知识库构建",
			Title:       "一键把整个收藏夹，变成可检索的知识库",
			Description: "同步 B站收藏夹后自动下载音频、语音转写、语义分块并向量化入库。收藏不再吃灰，变成随取随用的第二大脑。",
			BulletsJSON: `["接入 B站收藏夹，防误删的可靠同步","语音转写全文入库，官方字幕优先","语义分块 + 向量索引，按含义而非关键词检索"]`,
			VisualKey:   "pipeline",
			CTALabel:    "构建知识库",
			CTAHref:     "/favorites",
			Tone:        "gray",
			Flip:        true,
			SortOrder:   2,
			Enabled:     true,
			CreatedAt:   &created,
			UpdatedAt:   &updated,
		},
		{
			Key:         "organize",
			Eyebrow:     "整理与组织",
			Title:       "笔记与思维导图，让知识自己长成树",
			Description: "AI 把视频要点整理成结构化笔记；对话里一句话，结论就能沉淀成导图节点，在画布上继续追问、补全。",
			BulletsJSON: `["对话 / 云盘文档一键整理成笔记","板聊建议以幽灵节点插入导图，Tab 确认即保存","修订历史、锚点与公开分享链接"]`,
			VisualKey:   "mindmap",
			CTALabel:    "开始整理",
			CTAHref:     "/notes",
			Tone:        "light",
			Flip:        false,
			SortOrder:   3,
			Enabled:     true,
			CreatedAt:   &created,
			UpdatedAt:   &updated,
		},
		{
			Key:         "review",
			Eyebrow:     "练习与回顾",
			Title:       "AI 出题检验，定时提醒，形成记忆闭环",
			Description: "根据知识库内容自动出题、自动批改；设定定时任务到点推送，答题结果反哺你的知识盲区地图。",
			BulletsJSON: `["按已学内容智能出题，逐题批改","定时出题：到点自动执行并提醒","知识盲区追踪，弱项看得见"]`,
			VisualKey:   "quiz",
			CTALabel:    "去练习",
			CTAHref:     "/quiz",
			Tone:        "gray",
			Flip:        true,
			SortOrder:   4,
			Enabled:     true,
			CreatedAt:   &created,
			UpdatedAt:   &updated,
		},
		{
			Key:         "cloud",
			Eyebrow:     "云端文档",
			Title:       "文档和视频，收进同一个知识库",
			Description: "上传到云盘的 PDF / Word / Markdown 自动解析入库，音频文件自动转写。所有知识与 B站收藏在同一处语义检索。",
			BulletsJSON: `["PDF / Word / Markdown 自动解析入库","音频文件自动语音转写","与收藏视频共用同一套语义检索"]`,
			VisualKey:   "cloud",
			CTALabel:    "打开云盘",
			CTAHref:     "/cloud-drive",
			Tone:        "light",
			Flip:        false,
			SortOrder:   5,
			Enabled:     true,
			CreatedAt:   &created,
			UpdatedAt:   &updated,
		},
		{
			Key:         "graph",
			Eyebrow:     "知识图谱",
			Title:       "知识连成网络，盲区一眼看穿",
			Description: "已学的知识点自动关联成图；哪些概念掌握扎实、哪些还是空白，图谱和盲区地图直接告诉你，学习路线不再靠感觉。",
			BulletsJSON: `["知识点自动关联，可视化浏览","结合测验结果标记知识盲区","按图索骥，规划下一步学什么"]`,
			VisualKey:   "graph",
			CTALabel:    "查看图谱",
			CTAHref:     "/graph",
			Tone:        "gray",
			Flip:        true,
			SortOrder:   6,
			Enabled:     true,
			CreatedAt:   &created,
			UpdatedAt:   &updated,
		},
	}
}
