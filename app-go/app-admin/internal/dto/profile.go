package dto

// Profile is the current console user's editable, non-privileged information.
type Profile struct {
	Username    string `json:"username"`
	DisplayName string `json:"displayName"`
	Email       string `json:"email"`
	Avatar      string `json:"avatar"`
	Phone       string `json:"phone"`
	Department  string `json:"department"`
	Title       string `json:"title"`
	Location    string `json:"location"`
	Bio         string `json:"bio"`
}

type ProfileUpdate struct {
	DisplayName *string `json:"displayName"`
	Email       *string `json:"email"`
	Avatar      *string `json:"avatar"`
	Phone       *string `json:"phone"`
	Department  *string `json:"department"`
	Title       *string `json:"title"`
	Location    *string `json:"location"`
	Bio         *string `json:"bio"`
}
