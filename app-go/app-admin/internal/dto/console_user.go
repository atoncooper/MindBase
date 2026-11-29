package dto

// Console account management wire contract (enterprise lifecycle): the console
// accounts live in admin_user (the SAME table the login/session flow uses),
// independent of the payment database.
//
// Nullable timestamps stay pointers so "never logged in" / "never locked"
// serialises as null; invitePending is only present while an invitation is
// outstanding.

// ConsoleUserItem is one GET /api/console/users row.
type ConsoleUserItem struct {
	ID                 int64   `json:"id"`
	Username           string  `json:"username"`
	DisplayName        string  `json:"displayName"`
	Email              string  `json:"email"`
	Phone              string  `json:"phone"`
	Department         string  `json:"department"`
	Title              string  `json:"title"`
	Role               string  `json:"role"`
	Status             string  `json:"status"`
	MustChangePassword bool    `json:"mustChangePassword"`
	FailedLogins       int     `json:"failedLogins"`
	LockedUntil        *string `json:"lockedUntil"`
	LastLoginAt        *string `json:"lastLoginAt"`
	LastLoginIP        string  `json:"lastLoginIp"`
	CreatedAt          *string `json:"createdAt"`
	CreatedBy          string  `json:"createdBy"`
	InvitePending      *bool   `json:"invitePending,omitempty"`
	InviteExpiresAt    *string `json:"inviteExpiresAt,omitempty"`
	Remark             string  `json:"remark"`
}

// ConsoleUserList is the GET /api/console/users body (username ASC).
type ConsoleUserList struct {
	Items []ConsoleUserItem `json:"items"`
}

// ConsoleUserCreateRequest is the POST /api/console/users body. mode defaults
// to "invite"; password is required (and policy-checked) for mode=password.
type ConsoleUserCreateRequest struct {
	Username    string `json:"username"`
	DisplayName string `json:"displayName"`
	Email       string `json:"email"`
	Phone       string `json:"phone"`
	Department  string `json:"department"`
	Title       string `json:"title"`
	Role        string `json:"role"`
	Mode        string `json:"mode"`
	Password    string `json:"password"`
	Remark      string `json:"remark"`
}

// ConsoleUserUpdateRequest is the PATCH /api/console/users/:id body. Nil fields
// are left untouched; an empty email clears the address.
type ConsoleUserUpdateRequest struct {
	DisplayName *string `json:"displayName"`
	Email       *string `json:"email"`
	Phone       *string `json:"phone"`
	Department  *string `json:"department"`
	Title       *string `json:"title"`
	Role        *string `json:"role"`
	Remark      *string `json:"remark"`
}

// ConsoleUserCreated is the POST /api/console/users success body. Activation
// fields are present only for mode=invite (and for the /invite rotation).
type ConsoleUserCreated struct {
	ID             int64   `json:"id"`
	Username       string  `json:"username"`
	Role           string  `json:"role"`
	Status         string  `json:"status"`
	ActivationPath string  `json:"activationPath,omitempty"`
	ExpiresAt      *string `json:"expiresAt,omitempty"`
}

// ActivationInfo is the public GET /api/activate success body (no session).
type ActivationInfo struct {
	Username    string `json:"username"`
	DisplayName string `json:"displayName"`
	Email       string `json:"email"`
	Role        string `json:"role"`
	ExpiresAt   string `json:"expiresAt"`
}
